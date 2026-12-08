export const HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING = 16_777_216;

export const CONSERVATIVE_FLOW_PROFILE = Object.freeze({
  profile: 'conservative',
  receiverInitialCreditWindowBytes: 2_097_152,
  receiverCreditGrantStepBytes: 524_288,
  receiverMaxQueuedBytes: 4_194_304,
  ownerChannelHighWaterMarkBytes: 1_048_576,
  ownerChannelLowWaterMarkBytes: 262_144,
});

export const HIGH_THROUGHPUT_FLOW_PROFILE = Object.freeze({
  profile: 'high_throughput',
  receiverInitialCreditWindowBytes: 8_388_608,
  receiverCreditGrantStepBytes: 2_097_152,
  receiverMaxQueuedBytes: 16_777_216,
  ownerChannelHighWaterMarkBytes: 4_194_304,
  ownerChannelLowWaterMarkBytes: 1_048_576,
});

const MOBILE_USER_AGENT_PATTERN =
  /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i;
const DISK_STREAMING_MODES = new Set(['file-system-access', 'opfs-download']);
const DIRECT_PATH_MODES = new Set(['local_lan', 'direct']);

function isPositiveFiniteInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Returns true for mobile/tablet browsers (including iPadOS desktop-UA touch devices)
 * where transfers must stay on the conservative memory profile.
 * @param {Navigator | undefined} navigatorObj
 */
export function isMobileBrowser(navigatorObj = globalThis.navigator) {
  if (!navigatorObj || typeof navigatorObj !== 'object') {
    return false;
  }

  if (navigatorObj.userAgentData?.mobile === true) {
    return true;
  }

  const ua = typeof navigatorObj.userAgent === 'string' ? navigatorObj.userAgent : '';
  if (MOBILE_USER_AGENT_PATTERN.test(ua)) {
    return true;
  }

  if (
    navigatorObj.platform === 'MacIntel' &&
    typeof navigatorObj.maxTouchPoints === 'number' &&
    navigatorObj.maxTouchPoints > 1
  ) {
    return true;
  }

  return false;
}

/**
 * Validates and clamps an AdaptiveFlowProfile configuration against the 16 MiB
 * queued-byte ceiling, falling back cleanly to the conservative MVP defaults.
 * @param {unknown} candidate
 */
export function normalizeFlowProfile(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return CONSERVATIVE_FLOW_PROFILE;
  }

  const profile =
    candidate.profile === 'high_throughput' ? 'high_throughput' : 'conservative';

  if (
    !isPositiveFiniteInt(candidate.receiverMaxQueuedBytes) ||
    !isPositiveFiniteInt(candidate.receiverInitialCreditWindowBytes) ||
    !isPositiveFiniteInt(candidate.receiverCreditGrantStepBytes) ||
    !isPositiveFiniteInt(candidate.ownerChannelHighWaterMarkBytes) ||
    !isPositiveFiniteInt(candidate.ownerChannelLowWaterMarkBytes)
  ) {
    return CONSERVATIVE_FLOW_PROFILE;
  }

  const receiverMaxQueuedBytes = Math.min(
    candidate.receiverMaxQueuedBytes,
    HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
  );
  const receiverInitialCreditWindowBytes = Math.min(
    candidate.receiverInitialCreditWindowBytes,
    receiverMaxQueuedBytes,
  );
  const receiverCreditGrantStepBytes = Math.min(
    candidate.receiverCreditGrantStepBytes,
    receiverInitialCreditWindowBytes,
  );
  const ownerChannelHighWaterMarkBytes = Math.min(
    candidate.ownerChannelHighWaterMarkBytes,
    HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
  );
  const ownerChannelLowWaterMarkBytes = Math.min(
    candidate.ownerChannelLowWaterMarkBytes,
    Math.max(1, ownerChannelHighWaterMarkBytes - 1),
  );

  return Object.freeze({
    profile,
    receiverInitialCreditWindowBytes,
    receiverCreditGrantStepBytes,
    receiverMaxQueuedBytes,
    ownerChannelHighWaterMarkBytes,
    ownerChannelLowWaterMarkBytes,
  });
}

/**
 * Selects high_throughput only for desktop browsers using streaming disk sinks
 * over direct LAN or direct internet P2P paths, keeping mobile, blob-download,
 * TURN relay, and unknown paths strictly on the conservative baseline.
 */
export function selectAdaptiveFlowProfile({
  persistenceMode,
  selectedPath,
  navigatorObj = globalThis.navigator,
} = {}) {
  if (isMobileBrowser(navigatorObj)) {
    return CONSERVATIVE_FLOW_PROFILE;
  }

  if (!DISK_STREAMING_MODES.has(persistenceMode)) {
    return CONSERVATIVE_FLOW_PROFILE;
  }

  if (
    !selectedPath ||
    selectedPath.relayed === true ||
    selectedPath.isRelay === true ||
    !DIRECT_PATH_MODES.has(selectedPath.mode)
  ) {
    return CONSERVATIVE_FLOW_PROFILE;
  }

  return HIGH_THROUGHPUT_FLOW_PROFILE;
}
