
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
const DEVICES_ROOT = "TXD-5/devices";
// Notified while SOC is rising.
const HIGH_MILESTONES = [80, 85, 90, 95, 100];
// Notified while SOC is falling.
const LOW_MILESTONES = [20, 15, 10, 5];

// Highest milestone reached at this SOC, or 0 when below 80%.
function getHighMilestone(soc) {
  return HIGH_MILESTONES.filter((m) => soc >= m).pop() || 0;
}

// Lowest milestone reached at this SOC, or 0 when above 20%.
function getLowMilestone(soc) {
  return LOW_MILESTONES.filter((m) => soc <= m).pop() || 0;
}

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
// 2. FUNCTION SOC MILESTONE NOTIFICATION
//    Rising: 80, 85, 90, 95, 100% - Falling: 20, 15, 10, 5%
// ======================================================

exports.onBatterySOCChanged = onValueWritten(
  {
    ref: `/${DEVICES_ROOT}/{deviceId}/CAN/battery/soc`,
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

    const newHigh = getHighMilestone(newSOC);
    const newLow = getLowMilestone(newSOC);

    // Last milestone notified; 0 means all milestones are armed.
    const stateRef = adminDB.ref(
      `${DEVICES_ROOT}/${deviceId}/notification_state`
    );
    const highRef = stateRef.child("soc_last_milestone");
    const lowRef = stateRef.child("soc_last_low_milestone");

    logger.info("SOC changed", {
      deviceId,
      oldSOC: oldValue,
      newSOC,
    });

    // ------------------------------------------
    // B. SOC outside a milestone range: re-arm that range
    // ------------------------------------------

    const rearmTasks = [];

    if (newHigh === 0) {
      rearmTasks.push(highRef.set(0));
    }

    if (newLow === 0) {
      rearmTasks.push(lowRef.set(0));
    }

    await Promise.all(rearmTasks);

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
    // D. Only trigger when reaching a new milestone
    // ------------------------------------------

    if (newSOC === oldSOC) {
      return;
    }

    const isLow = newSOC < oldSOC;

    // Re-arm the milestones that SOC has moved back past.
    if (isLow && newHigh !== 0) {
      await highRef.set(newHigh);
    } else if (!isLow && newLow !== 0) {
      await lowRef.set(newLow);
    }

    const newMilestone = isLow ? newLow : newHigh;
    const oldMilestone = isLow
      ? getLowMilestone(oldSOC)
      : getHighMilestone(oldSOC);

    if (newMilestone === 0 || newMilestone === oldMilestone) {
      logger.info("SOC has not reached a new milestone.", {
        deviceId,
        oldSOC,
        newSOC,
      });

      return;
    }

    const milestoneRef = isLow ? lowRef : highRef;

    logger.info("SOC reached a new milestone!", {
      deviceId,
      oldSOC,
      newSOC,
      milestone: newMilestone,
    });

    // ------------------------------------------
    // E. Read FCM tokens
    // ------------------------------------------

    const tokenRef = adminDB.ref(
      `${DEVICES_ROOT}/${deviceId}/fcm_tokens`
    );

    const tokenSnapshot = await tokenRef.get();

    if (!tokenSnapshot.exists()) {
      logger.warn("No FCM tokens found", { deviceId });
      // Not a transient error: do not retry.
      return;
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
      // Not a transient error: do not retry.
      return;
    }

    // ------------------------------------------
    // F. Prevent duplicate notifications
    // ------------------------------------------

    let previousMilestone = 0;

    const claim = await milestoneRef.transaction((current) => {
      previousMilestone = Number(current) || 0;

      const alreadySent = isLow
        ? previousMilestone !== 0 && previousMilestone <= newMilestone
        : previousMilestone >= newMilestone;

      if (alreadySent) {
        return;
      }

      return newMilestone;
    });

    if (!claim.committed) {
      logger.info("SOC milestone notification already sent.", {
        deviceId,
        milestone: newMilestone,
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
            body: isLow
              ? `Battery is low: SOC is down to ${newSOC}%!`
              : `Battery SOC has reached ${newSOC}%!`,
          },

          data: {
            type: `SOC_${newMilestone}`,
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
        // Keep the state if a newer event has already changed it.
        await milestoneRef.transaction((current) =>
          current === null || current === newMilestone
            ? previousMilestone
            : undefined
        );
      }

      logger.error("SOC notification failed", {
        deviceId,
        error: error.message,
      });

      throw error;
    }
  }
);
