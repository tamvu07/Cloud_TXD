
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
// Used when notification_config is missing or invalid.
const DEFAULT_SOC_MODE = "multi";
// Rising SOC.
const DEFAULT_SOC_TARGET = 80;
const MIN_SOC_TARGET = 10;
const MAX_SOC_TARGET = 100;
// Falling SOC.
const DEFAULT_SOC_LOW_TARGET = 20;
const MIN_SOC_LOW_TARGET = 5;
const MAX_SOC_LOW_TARGET = 50;
// Gap between two milestones in "multi" mode.
const SOC_STEP = 5;
// A milestone can notify again only after SOC moves back more than this past it.
const SOC_REARM_GAP = 5;
// Stands for the 0% milestone in soc_last_low_milestone, where 0 already means
// "nothing sent yet".
const EMPTY_MILESTONE = -1;

function parseModeAndTarget(rawMode, rawTarget, { min, max, fallback }) {
  const mode = ["single", "multi"].includes(rawMode)
    ? rawMode
    : DEFAULT_SOC_MODE;
  const value = Number(rawTarget);
  const target =
    Number.isInteger(value) && value >= min && value <= max ? value : fallback;

  return { mode, target, key: `${mode}:${target}` };
}

// notification_config: {
//   soc_high_mode: "single" | "multi",  soc_high_target: 10-100  (rising)
//   soc_low_mode: "single" | "multi",   soc_low_target: 5-50     (falling)
// }
function parseSocConfig(config) {
  return {
    high: parseModeAndTarget(config?.soc_high_mode, config?.soc_high_target, {
      min: MIN_SOC_TARGET,
      max: MAX_SOC_TARGET,
      fallback: DEFAULT_SOC_TARGET,
    }),
    low: parseModeAndTarget(config?.soc_low_mode, config?.soc_low_target, {
      min: MIN_SOC_LOW_TARGET,
      max: MAX_SOC_LOW_TARGET,
      fallback: DEFAULT_SOC_LOW_TARGET,
    }),
  };
}

// single: [target] - multi: target, target + 5, ... up to 100.
function getHighMilestones({ mode, target }) {
  if (mode === "single") {
    return [target];
  }

  const milestones = [];

  for (let m = target; m <= 100; m += SOC_STEP) {
    milestones.push(m);
  }

  return milestones;
}

// Highest milestone reached at this SOC, or 0 when below all of them.
function getHighMilestone(soc, milestones) {
  return milestones.filter((m) => soc >= m).pop() || 0;
}

// single: [target] - multi: target, target - 5, ... down to 0 (EMPTY_MILESTONE).
function getLowMilestones({ mode, target }) {
  if (mode === "single") {
    return [target];
  }

  const milestones = [];

  for (let m = target; m > 0; m -= SOC_STEP) {
    milestones.push(m);
  }

  return [...milestones, EMPTY_MILESTONE];
}

// Lowest milestone reached at this SOC, or 0 when above all of them.
function getLowMilestone(soc, milestones) {
  return (
    milestones
      .filter((m) => soc <= (m === EMPTY_MILESTONE ? 0 : m))
      .pop() || 0
  );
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
//    Rising: set by notification_config (default 80, 85, 90, 95, 100%)
//    Falling: set by notification_config (default 20, 15, 10, 5, 0%)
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

    // Last milestone notified; 0 means all milestones are armed.
    const stateRef = adminDB.ref(
      `${DEVICES_ROOT}/${deviceId}/notification_state`
    );
    const highRef = stateRef.child("soc_last_milestone");
    const lowRef = stateRef.child("soc_last_low_milestone");

    const [socSnapshot, configSnapshot, stateSnapshot] = await Promise.all([
      adminDB.ref(`${DEVICES_ROOT}/${deviceId}/CAN/battery/soc`).get(),
      adminDB.ref(`${DEVICES_ROOT}/${deviceId}/notification_config`).get(),
      stateRef.get(),
    ]);

    // The device may have been deleted since this event fired (late event or
    // retry). Writing notification_state now would create it again.
    if (!socSnapshot.exists()) {
      logger.warn("Device no longer exists. Nothing written.", { deviceId });
      return;
    }

    const socConfig = parseSocConfig(configSnapshot.val());
    const highMilestones = getHighMilestones(socConfig.high);
    const lowMilestones = getLowMilestones(socConfig.low);
    const newHigh = getHighMilestone(newSOC, highMilestones);
    const newLow = getLowMilestone(newSOC, lowMilestones);

    logger.info("SOC changed", {
      deviceId,
      oldSOC: oldValue,
      newSOC,
      highConfig: socConfig.high.key,
      lowConfig: socConfig.low.key,
    });

    // ------------------------------------------
    // B. Re-arm milestones
    // ------------------------------------------

    // Config changed: milestones sent under the old config no longer count.
    const state = stateSnapshot.val() || {};
    const previousHighKey =
      state.soc_config_key ?? `${DEFAULT_SOC_MODE}:${DEFAULT_SOC_TARGET}`;
    const previousLowKey =
      state.soc_low_config_key ??
      `${DEFAULT_SOC_MODE}:${DEFAULT_SOC_LOW_TARGET}`;
    const configUpdates = {};

    if (previousHighKey !== socConfig.high.key) {
      configUpdates.soc_last_milestone = 0;
      configUpdates.soc_config_key = socConfig.high.key;
    }

    if (previousLowKey !== socConfig.low.key) {
      configUpdates.soc_last_low_milestone = 0;
      configUpdates.soc_low_config_key = socConfig.low.key;
    }

    if (Object.keys(configUpdates).length > 0) {
      await stateRef.update(configUpdates);
    }

    // Only ever re-arms, and keeps a milestone as sent until SOC is more than
    // SOC_REARM_GAP past it, so 80 -> 79 -> 80 or 20 -> 21 -> 20 does not repeat.
    const heldHigh = getHighMilestone(newSOC + SOC_REARM_GAP, highMilestones);
    const heldLow = getLowMilestone(newSOC - SOC_REARM_GAP, lowMilestones);

    await Promise.all([
      highRef.transaction((current) =>
        Math.min(Number(current) || 0, heldHigh)
      ),
      lowRef.transaction((current) => {
        const sent = Number(current) || 0;

        return sent === 0 || heldLow === 0 ? 0 : Math.max(sent, heldLow);
      }),
    ]);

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

    const newMilestone = isLow ? newLow : newHigh;
    const oldMilestone = isLow
      ? getLowMilestone(oldSOC, lowMilestones)
      : getHighMilestone(oldSOC, highMilestones);

    if (newMilestone === 0 || newMilestone === oldMilestone) {
      logger.info("SOC has not reached a new milestone.", {
        deviceId,
        oldSOC,
        newSOC,
      });

      return;
    }

    const milestoneRef = isLow ? lowRef : highRef;
    const milestonePercent =
      newMilestone === EMPTY_MILESTONE ? 0 : newMilestone;

    logger.info("SOC reached a new milestone!", {
      deviceId,
      oldSOC,
      newSOC,
      milestone: milestonePercent,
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
        milestone: milestonePercent,
      });

      return;
    }

    // ------------------------------------------
    // G. Send FCM notifications
    // ------------------------------------------

    let totalSuccess = 0;
    let totalFailure = 0;

    let body = `Battery SOC has reached ${newSOC}%!`;

    if (isLow) {
      body =
        newSOC === 0
          ? "Battery is empty: SOC is 0%!"
          : `Battery is low: SOC is down to ${newSOC}%!`;
    }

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
            body,
          },

          data: {
            type: `SOC_${milestonePercent}`,
            direction: isLow ? "low" : "high",
            milestone: String(milestonePercent),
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
        await milestoneRef.transaction((current) => {
          // null: not loaded yet, or the device was deleted. Returning null
          // creates nothing, and runs again if the server has a value.
          if (current === null) {
            return null;
          }

          return current === newMilestone ? previousMilestone : undefined;
        });
      }

      logger.error("SOC notification failed", {
        deviceId,
        error: error.message,
      });

      throw error;
    }
  }
);
