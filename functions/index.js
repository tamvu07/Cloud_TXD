
const { setGlobalOptions } = require("firebase-functions");
// const { onRequest } = require("firebase-functions/v2/https");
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

// Active FCM tokens of a device: Map of token -> database refs holding it.
// Structure:
// fcm_tokens/{uid}/{installationID}/token
// fcm_tokens/{uid}/{installationID}/enabled
async function getActiveTokens(deviceId) {
  const tokenRef = adminDB.ref(`${DEVICES_ROOT}/${deviceId}/fcm_tokens`);
  const users = (await tokenRef.get()).val() || {};
  const tokenMap = new Map();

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

        tokenMap.get(token).push(tokenRef.child(`${uid}/${installationID}`));
      }
    }
  }

  return tokenMap;
}

// Sends to every token and removes the invalid ones. When nothing could be
// sent, calls rollback() so a retry can send again. Rethrows every error.
async function sendNotification({ deviceId, tokenMap, body, data, rollback }) {
  const tokens = Array.from(tokenMap.keys());
  let totalSuccess = 0;
  let totalFailure = 0;

  try {
    logger.info("Sending notification", {
      deviceId,
      type: data.type,
      tokenCount: tokens.length,
    });

    // FCM multicast supports up to 500 tokens per batch.
    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);

      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: { title: "TXD Battery", body },
        data,
        apns: { payload: { aps: { sound: "default" } } },
      });

      totalSuccess += response.successCount;
      totalFailure += response.failureCount;

      // Remove invalid FCM tokens.
      const cleanupTasks = [];

      response.responses.forEach((result, index) => {
        const errorCode = result.error?.code;

        if (
          !result.success &&
          (errorCode === "messaging/registration-token-not-registered" ||
            errorCode === "messaging/invalid-registration-token")
        ) {
          for (const path of tokenMap.get(batch[index]) || []) {
            cleanupTasks.push(path.remove());
          }
        }
      });

      await Promise.all(cleanupTasks);
    }

    if (totalSuccess === 0) {
      throw new Error("All FCM notifications failed");
    }

    logger.info("Notification completed", {
      deviceId,
      type: data.type,
      totalSuccess,
      totalFailure,
    });
  } catch (error) {
    if (totalSuccess === 0) {
      await rollback();
    }

    logger.error("Notification failed", {
      deviceId,
      type: data.type,
      totalSuccess,
      totalFailure,
      error: error.message,
    });

    throw error;
  }
}

// ======================================================
// 1. FUNCTION TEST
// ======================================================

// exports.helloTXD = onRequest(
//   { region: REGION },
//   (req, res) => {
//     logger.info("TXD Cloud Functions is running");
// 
//     res.status(200).json({
//       success: true,
//       message: "Hello TXD! Cloud Functions is working.",
//       project: "txd-2-700e0",
//       region: REGION,
//     });
//   }
// );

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

    const tokenMap = await getActiveTokens(deviceId);

    if (tokenMap.size === 0) {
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

    let body = `Battery SOC has reached ${newSOC}%!`;

    if (isLow) {
      body =
        newSOC === 0
          ? "Battery is empty: SOC is 0%!"
          : `Battery is low: SOC is down to ${newSOC}%!`;
    }

    await sendNotification({
      deviceId,
      tokenMap,
      body,
      data: {
        type: `SOC_${milestonePercent}`,
        direction: isLow ? "low" : "high",
        milestone: String(milestonePercent),
        deviceId: String(deviceId),
        soc: String(newSOC),
      },
      // Keep the state if a newer event has already changed it.
      rollback: () =>
        milestoneRef.transaction((current) => {
          // null: not loaded yet, or the device was deleted. Returning null
          // creates nothing, and runs again if the server has a value.
          if (current === null) {
            return null;
          }

          return current === newMilestone ? previousMilestone : undefined;
        }),
    });
  }
);

// ======================================================
// 3. FUNCTION CHARGE STATE NOTIFICATION
//    charge_state: "charging" | "unplugged"
// ======================================================

const CHARGE_STATES = ["charging", "unplugged"];
// States that start a new charge session. "full" is not one of them: the
// device can briefly go unplugged -> full -> unplugged after charging ends.
const SESSION_START_STATES = ["charging", "almost_full"];

// Tracks the charge session. A new one re-arms the SOC 100% and charge full
// notifications, so each session can send them once even if SOC never dropped
// more than SOC_REARM_GAP. One transaction, so a retry cannot do half of it.
async function updateChargeSession(deviceId, chargeState) {
  const active = SESSION_START_STATES.includes(chargeState);

  if (!active && chargeState !== "unplugged") {
    return;
  }

  let started = false;

  await adminDB
    .ref(`${DEVICES_ROOT}/${deviceId}/notification_state`)
    .transaction((current) => {
      const state = current || {};

      started = active && state.charge_session_active !== true;

      const next = { ...state, charge_session_active: active };

      if (started) {
        // 99: only the 100% milestone can notify again, not the lower ones.
        next.soc_last_milestone = Math.min(
          Number(state.soc_last_milestone) || 0,
          99
        );
        next.charge_full_notified = null;
      }

      return next;
    });

  if (started) {
    logger.info("New charge session. Full notifications re-armed.", {
      deviceId,
      chargeState,
    });
  }
}

function getChargeBody(chargeState, soc, remainMin) {
  const hasSOC = typeof soc === "number" && soc >= 0 && soc <= 100;
  const socText = hasSOC ? ` SOC is ${soc}%.` : "";

  if (chargeState === "unplugged") {
    return `Charger unplugged.${socText}`;
  }

  const remainText =
    typeof remainMin === "number" && remainMin > 0
      ? ` About ${Math.round(remainMin)} min remaining.`
      : "";

  return `Battery is charging.${socText}${remainText}`;
}

exports.onChargeStateChanged = onValueWritten(
  {
    ref: `/${DEVICES_ROOT}/{deviceId}/CAN/battery/charge_state`,
    instance: DATABASE_INSTANCE,
    region: REGION,
    retry: true,
  },
  async (event) => {
    const deviceId = event.params.deviceId;
    const oldState = event.data.before.val();
    const newState = event.data.after.val();

    if (
      !CHARGE_STATES.includes(newState) &&
      !SESSION_START_STATES.includes(newState)
    ) {
      logger.info("Charge state ignored", { deviceId, newState });
      return;
    }

    const batterySnapshot = await adminDB
      .ref(`${DEVICES_ROOT}/${deviceId}/CAN/battery`)
      .get();
    const battery = batterySnapshot.val() || {};

    // Late event or retry: the state has changed again, or the device was
    // deleted. Writing notification_state now would create it again.
    if (battery.charge_state !== newState) {
      logger.info("Charge state is outdated. No notification.", {
        deviceId,
        newState,
      });
      return;
    }

    await updateChargeSession(deviceId, newState);

    // "almost_full" only affects the session; it has no notification.
    if (!CHARGE_STATES.includes(newState)) {
      return;
    }

    // Claim this state so duplicate events do not notify twice.
    const lastStateRef = adminDB.ref(
      `${DEVICES_ROOT}/${deviceId}/notification_state/charge_last_state`
    );
    let previousState = null;

    const claim = await lastStateRef.transaction((current) => {
      previousState = current;

      return current === newState ? undefined : newState;
    });

    if (!claim.committed) {
      logger.info("Charge state already notified.", { deviceId, newState });
      return;
    }

    // First write: only remember the state.
    if (oldState === null && previousState === null) {
      logger.info("First charge state write. No notification.", {
        deviceId,
        newState,
      });
      return;
    }

    // Keep the state if a newer event has already changed it.
    const rollback = () =>
      lastStateRef.transaction((current) => {
        if (current === null) {
          return null;
        }

        return current === newState ? previousState : undefined;
      });

    let tokenMap;

    try {
      tokenMap = await getActiveTokens(deviceId);
    } catch (error) {
      await rollback();
      throw error;
    }

    if (tokenMap.size === 0) {
      logger.warn("No active FCM tokens", { deviceId });
      // Not a transient error: do not retry.
      return;
    }

    const { soc, charge_remain_min: remainMin } = battery;
    const data = {
      type: newState === "charging" ? "CHARGE_STARTED" : "CHARGE_UNPLUGGED",
      charge_state: newState,
      deviceId: String(deviceId),
    };

    // FCM data values must be strings.
    if (soc !== undefined) {
      data.soc = String(soc);
    }

    if (newState === "charging" && remainMin !== undefined) {
      data.charge_remain_min = String(remainMin);
    }

    await sendNotification({
      deviceId,
      tokenMap,
      body: getChargeBody(newState, soc, remainMin),
      data,
      rollback,
    });
  }
);

// ======================================================
// 4. FUNCTION CHARGE FULL NOTIFICATION
//    Sent on top of the SOC 100% notification, when soc = 100 and
//    charge_full = true. Either value can be the last one to arrive, so both
//    are watched; charge_full_notified keeps it to one notification until the
//    next charge session, or until SOC drops below 95%.
// ======================================================

// Leaves time for the SOC 100% notification to go out first.
const CHARGE_FULL_DELAY_MS = 5000;

function getChargeFullRef(deviceId) {
  return adminDB.ref(
    `${DEVICES_ROOT}/${deviceId}/notification_state/charge_full_notified`
  );
}

async function notifyChargeFull(deviceId) {
  await new Promise((resolve) => setTimeout(resolve, CHARGE_FULL_DELAY_MS));

  // Read after the delay. Also covers late events and deleted devices.
  const batterySnapshot = await adminDB
    .ref(`${DEVICES_ROOT}/${deviceId}/CAN/battery`)
    .get();
  const battery = batterySnapshot.val() || {};

  if (Number(battery.soc) !== 100 || battery.charge_full !== true) {
    logger.info("Battery is not fully charged. No notification.", {
      deviceId,
      soc: battery.soc,
      chargeFull: battery.charge_full,
    });
    return;
  }

  const tokenMap = await getActiveTokens(deviceId);

  if (tokenMap.size === 0) {
    logger.warn("No active FCM tokens", { deviceId });
    // Not a transient error: do not retry.
    return;
  }

  const fullRef = getChargeFullRef(deviceId);
  const claim = await fullRef.transaction((current) =>
    current === true ? undefined : true
  );

  if (!claim.committed) {
    logger.info("Charge full already notified.", { deviceId });
    return;
  }

  await sendNotification({
    deviceId,
    tokenMap,
    body: "Battery is fully charged!",
    data: {
      type: "CHARGE_FULL",
      charge_full: "true",
      deviceId: String(deviceId),
      soc: String(battery.soc),
    },
    rollback: () => fullRef.remove(),
  });
}

exports.onChargeFullChanged = onValueWritten(
  {
    ref: `/${DEVICES_ROOT}/{deviceId}/CAN/battery/charge_full`,
    instance: DATABASE_INSTANCE,
    region: REGION,
    retry: true,
  },
  async (event) => {
    // First write (before is null): no notification, same as SOC.
    if (!event.data.before.exists() || event.data.after.val() !== true) {
      return;
    }

    await notifyChargeFull(event.params.deviceId);
  }
);

exports.onBatterySOCFull = onValueWritten(
  {
    ref: `/${DEVICES_ROOT}/{deviceId}/CAN/battery/soc`,
    instance: DATABASE_INSTANCE,
    region: REGION,
    retry: true,
  },
  async (event) => {
    const deviceId = event.params.deviceId;

    // Deleted value or first write.
    if (!event.data.before.exists() || !event.data.after.exists()) {
      return;
    }

    const newSOC = Number(event.data.after.val());

    // Re-arm at the same point as the SOC 100% milestone.
    if (newSOC + SOC_REARM_GAP < 100) {
      await getChargeFullRef(deviceId).remove();
      return;
    }

    if (newSOC === 100) {
      await notifyChargeFull(deviceId);
    }
  }
);
