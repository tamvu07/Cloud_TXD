
const { setGlobalOptions } = require("firebase-functions");
const { onRequest } = require("firebase-functions/v2/https");
const { onValueWritten } = require("firebase-functions/v2/database");
const logger = require("firebase-functions/logger");

const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();

setGlobalOptions({
  maxInstances: 10,
});

const adminDB = getDatabase();
const messaging = getMessaging();

const REGION = "asia-southeast1";
const DATABASE_INSTANCE = "txd-2-700e0-default-rtdb";
const SOC_THRESHOLD = 80;

// ======================================================
// 1. FUNCTION TEST
// ======================================================

exports.helloTXD = onRequest(
  { region: REGION },
  (req, res) => {
    logger.info("TXD Cloud Functions is running");

    res.status(200).json({
      success: true,
      message: "Hello TXD! Cloud Functions is working.",
      project: "txd-2-700e0",
      region: REGION,
    });
  }
);

// ======================================================
// 2. FUNCTION SOC 80% NOTIFICATION
// ======================================================

exports.onBatterySOCChanged = onValueWritten(
  {
    ref: "/TXD-3/devices/{deviceId}/CAN/battery/soc",
    instance: DATABASE_INSTANCE,
    region: REGION,
    retry: true,
  },
  async (event) => {
    const deviceId = event.params.deviceId;

    const oldValue = event.data.before.val();
    const newValue = event.data.after.val();

    // ------------------------------------------
    // A. Validate SOC
    // ------------------------------------------

    // Ignore deleted SOC values.
    if (newValue === null || newValue === undefined) {
      logger.info("SOC deleted or empty", { deviceId });
      return;
    }

    const newSOC = Number(newValue);

    if (
      !Number.isFinite(newSOC) ||
      newSOC < 0 ||
      newSOC > 100
    ) {
      logger.warn("Invalid SOC value", {
        deviceId,
        newValue,
      });
      return;
    }

    const stateRef = adminDB.ref(
      `TXD-3/devices/${deviceId}/notification_state`
    );

    logger.info("SOC changed", {
      deviceId,
      oldSOC: oldValue,
      newSOC,
    });

    // ------------------------------------------
    // B. SOC below 80%: re-arm notification
    // ------------------------------------------

    if (newSOC < SOC_THRESHOLD) {
      await stateRef.child("soc80_sent").set(false);

      logger.info("SOC below threshold. Notification re-armed.", {
        deviceId,
        newSOC,
      });

      return;
    }

    // ------------------------------------------
    // C. Ignore first SOC write
    // ------------------------------------------

    if (oldValue === null || oldValue === undefined) {
      logger.info("First SOC write. No notification.", {
        deviceId,
        newSOC,
      });

      return;
    }

    const oldSOC = Number(oldValue);

    if (!Number.isFinite(oldSOC)) {
      logger.warn("Invalid previous SOC value", {
        deviceId,
        oldValue,
      });
      return;
    }

    // ------------------------------------------
    // D. Only trigger when crossing 80%
    // ------------------------------------------

    if (oldSOC >= SOC_THRESHOLD || newSOC < SOC_THRESHOLD) {
      logger.info("SOC has not crossed threshold.", {
        deviceId,
        oldSOC,
        newSOC,
      });

      return;
    }

    logger.info("SOC crossed 80% threshold!", {
      deviceId,
      oldSOC,
      newSOC,
    });

    // ------------------------------------------
    // E. Read FCM tokens
    // ------------------------------------------

    const tokenRef = adminDB.ref(
      `TXD-3/devices/${deviceId}/fcm_tokens`
    );

    const tokenSnapshot = await tokenRef.get();

    if (!tokenSnapshot.exists()) {
      logger.warn("No FCM tokens found", { deviceId });
      throw new Error(`No FCM tokens found for device ${deviceId}`);
    }

    const users = tokenSnapshot.val();
    const tokenMap = new Map();

    // Structure:
    // fcm_tokens/{uid}/{installationID}/token
    // fcm_tokens/{uid}/{installationID}/enabled

    for (const [uid, installations] of Object.entries(users)) {
      if (!installations || typeof installations !== "object") {
        continue;
      }

      for (const [installationID, item] of Object.entries(installations)) {
        if (
          item &&
          item.enabled === true &&
          typeof item.token === "string" &&
          item.token.trim().length > 0
        ) {
          const token = item.token.trim();

          if (!tokenMap.has(token)) {
            tokenMap.set(token, []);
          }

          tokenMap.get(token).push(
            tokenRef.child(`${uid}/${installationID}`)
          );
        }
      }
    }

    const tokens = Array.from(tokenMap.keys());

    if (tokens.length === 0) {
      logger.warn("No active FCM tokens", { deviceId });
      throw new Error(`No active FCM tokens for device ${deviceId}`);
    }

    // ------------------------------------------
    // F. Prevent duplicate notifications
    // ------------------------------------------

    const claim = await stateRef.child("soc80_sent").transaction(
      (current) => {
        if (current === true) {
          return;
        }

        return true;
      }
    );

    if (!claim.committed) {
      logger.info("SOC 80 notification already sent.", {
        deviceId,
      });

      return;
    }

    // ------------------------------------------
    // G. Send FCM notifications
    // ------------------------------------------

    let totalSuccess = 0;
    let totalFailure = 0;

    try {
      logger.info("Sending SOC notification", {
        deviceId,
        soc: newSOC,
        tokenCount: tokens.length,
      });

      // FCM multicast supports up to 500 tokens per batch.
      for (let i = 0; i < tokens.length; i += 500) {
        const batch = tokens.slice(i, i + 500);

        const response = await messaging.sendEachForMulticast({
          tokens: batch,

          notification: {
            title: "TXD Battery",
            body: `Battery SOC has reached ${newSOC}%!`,
          },

          data: {
            type: "SOC_80",
            deviceId: String(deviceId),
            soc: String(newSOC),
          },

          apns: {
            payload: {
              aps: {
                sound: "default",
              },
            },
          },
        });

        totalSuccess += response.successCount;
        totalFailure += response.failureCount;

        logger.info("FCM batch result", {
          deviceId,
          successCount: response.successCount,
          failureCount: response.failureCount,
        });

        // ------------------------------------------
        // H. Remove invalid FCM tokens
        // ------------------------------------------

        const cleanupTasks = [];

        response.responses.forEach((result, index) => {
          if (result.success) {
            return;
          }

          const errorCode = result.error?.code;

          if (
            errorCode === "messaging/registration-token-not-registered" ||
            errorCode === "messaging/invalid-registration-token"
          ) {
            const invalidToken = batch[index];
            const paths = tokenMap.get(invalidToken) || [];

            for (const path of paths) {
              cleanupTasks.push(path.remove());
            }
          }
        });

        await Promise.all(cleanupTasks);
      }

      // ------------------------------------------
      // I. Handle FCM results
      // ------------------------------------------

      if (totalSuccess === 0) {
        await stateRef.child("soc80_sent").set(false);

        logger.error("All FCM notifications failed", {
          deviceId,
          totalSuccess,
          totalFailure,
        });

        throw new Error("All FCM notifications failed");
      }

      logger.info("SOC notification completed", {
        deviceId,
        soc: newSOC,
        totalSuccess,
        totalFailure,
      });

    } catch (error) {
      // Allow retry if the entire sending operation failed.
      if (totalSuccess === 0) {
        await stateRef.child("soc80_sent").set(false);
      }

      logger.error("SOC notification failed", {
        deviceId,
        error: error.message,
      });

      throw error;
    }
  }
);
