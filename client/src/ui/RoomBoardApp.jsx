import React, { useEffect, useMemo, useRef, useState } from 'react';
import { extractFilesFromDataTransfer } from '../board/folder-drop.js';
import { formatBinaryBytes } from '../persistence/capability-limits.js';
import { buildQrSvgPath, encodeQrMatrix } from './qr-code.js';
import {
  createInitialRoomBoardUiState,
  createRoomBoardController,
  normalizeJoinInputValue,
} from './room-board-controller.js';
import { createTransferGuard } from './transfer-guard.js';

function formatEta(etaSeconds) {
  if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return null;
  }
  if (etaSeconds < 60) {
    return `${etaSeconds}s left`;
  }
  const mins = Math.floor(etaSeconds / 60);
  const secs = etaSeconds % 60;
  return `${mins}m ${secs}s left`;
}

function formatTransferStateLabel(transfer) {
  switch (transfer.state) {
    case 'requesting':
      return 'Requesting';
    case 'active':
      return transfer.directionLabel === 'sending' ? 'Sending' : 'Downloading';
    case 'paused_by_user':
      return 'Paused';
    case 'paused_reconnecting':
      return 'Paused (reconnecting)';
    case 'resuming':
      return 'Resuming';
    case 'completed':
      return 'Completed';
    case 'cancelled':
      return 'Cancelled';
    case 'rejected':
      return transfer.rejectReason ? `Rejected (${transfer.rejectReason})` : 'Rejected';
    case 'failed':
      return transfer.errorCode ? `Failed (${transfer.errorCode})` : 'Failed';
    default:
      return transfer.state;
  }
}

function formatPeerBanner(state, nowMs = Date.now()) {
  if (state.peerState === 'waiting_for_peer') {
    return 'Waiting for another peer';
  }
  if (state.remoteSyncState === 'peer_disconnected_grace') {
    const remainingSec =
      typeof state.remoteGraceEndsAt === 'number' && Number.isFinite(state.remoteGraceEndsAt)
        ? Math.max(0, Math.ceil((state.remoteGraceEndsAt - nowMs) / 1000))
        : 60;
    return `Peer disconnected (${remainingSec}s reconnect window)`;
  }
  if (state.peerReady) {
    return 'Encrypted peer session ready';
  }
  if (state.peerState === 'connected') {
    return 'Negotiating encrypted channels';
  }
  return 'Reconnecting to peer';
}

export default function RoomBoardApp({ controller, initialState, analytics } = {}) {
  const internalControllerRef = useRef(null);
  const fileInputRef = useRef(null);
  const qrToggleRef = useRef(null);
  const initialRobotsContentRef = useRef(null);
  const transferGuardRef = useRef(null);
  const [joinInput, setJoinInput] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [safetyInfoOpen, setSafetyInfoOpen] = useState(false);
  const [graceNowMs, setGraceNowMs] = useState(() => Date.now());

  const [uiState, setUiState] = useState(() => {
    if (controller) {
      return controller.getState();
    }
    return createInitialRoomBoardUiState(initialState);
  });
  const hasActiveRoom = Boolean(uiState.roomId);
  const prevHasActiveRoomRef = useRef(hasActiveRoom);

  useEffect(() => {
    if (initialState && !controller) {
      return undefined;
    }
    const active = controller ?? createRoomBoardController();
    const ownsController = !controller;
    internalControllerRef.current = active;
    setUiState(active.getState());
    const unsubscribe = active.subscribe((nextState) => {
      setUiState(nextState);
    });

    return () => {
      unsubscribe();
      if (ownsController) {
        active.dispose();
        internalControllerRef.current = null;
      }
    };
  }, [controller, initialState]);

  const activeController = controller ?? internalControllerRef.current;
  const safetyDisplay = uiState.safetyFingerprint?.display ?? null;
  useEffect(() => {
    setSafetyInfoOpen(false);
  }, [safetyDisplay]);
  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) {
      return undefined;
    }
    const robotsMeta = document.querySelector('meta[name="robots"]');
    if (!robotsMeta) {
      return undefined;
    }
    if (initialRobotsContentRef.current === null) {
      initialRobotsContentRef.current =
        robotsMeta.getAttribute('content') ?? 'index, follow';
    }
    const initialContent = initialRobotsContentRef.current;
    robotsMeta.setAttribute(
      'content',
      uiState.roomId ? 'noindex, nofollow' : initialContent,
    );
    return () => {
      robotsMeta.setAttribute('content', initialContent);
    };
  }, [uiState.roomId]);
  useEffect(() => {
    const previous = prevHasActiveRoomRef.current;
    prevHasActiveRoomRef.current = hasActiveRoom;
    if (!analytics?.enabled || previous === hasActiveRoom) {
      return;
    }
    analytics.trackPageView(hasActiveRoom ? '/room' : '/');
  }, [analytics, hasActiveRoom]);
  useEffect(() => {
    const guard = createTransferGuard();
    transferGuardRef.current = guard;
    return () => {
      guard.dispose();
      transferGuardRef.current = null;
    };
  }, []);
  useEffect(() => {
    transferGuardRef.current?.update(uiState.transfers);
  }, [uiState.transfers]);
  const isGraceWindowActive =
    uiState.remoteSyncState === 'peer_disconnected_grace' &&
    typeof uiState.remoteGraceEndsAt === 'number';
  useEffect(() => {
    if (!isGraceWindowActive) {
      return undefined;
    }
    setGraceNowMs(Date.now());
    const timer = setInterval(() => {
      setGraceNowMs(Date.now());
    }, 500);
    return () => {
      clearInterval(timer);
    };
  }, [isGraceWindowActive, uiState.remoteGraceEndsAt]);
  const isConnected = uiState.connectionStatus === 'connected';
  const showShareControls = Boolean(uiState.hasShareUrl || uiState.shareUrl);
  const qrPayload = useMemo(() => {
    if (!uiState.qrVisible) {
      return null;
    }
    if (uiState.qrPayload) {
      return uiState.qrPayload;
    }
    if (!uiState.shareUrl) {
      return null;
    }
    try {
      const encoded = encodeQrMatrix(uiState.shareUrl);
      const quietZone = 4;
      const totalSize = encoded.size + quietZone * 2;
      return {
        viewBox: `0 0 ${totalSize} ${totalSize}`,
        path: buildQrSvgPath(encoded.matrix, quietZone),
      };
    } catch {
      return null;
    }
  }, [uiState.qrVisible, uiState.qrPayload, uiState.shareUrl]);

  const handleJoinSubmit = (event) => {
    event.preventDefault();
    if (!activeController || !isConnected || uiState.roomId || joinInput.trim() === '') {
      return;
    }
    const submitted = joinInput;
    setJoinInput('');
    void activeController.joinRoom(submitted);
  };

  const handleFileSelection = (fileList) => {
    if (!activeController || !fileList || fileList.length === 0) {
      return;
    }
    void activeController.addLocalFiles(fileList);
  };

  const handleDropzoneKeyDown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInputRef.current?.click();
    }
  };

  return (
    <main className="glass-card board-shell">
      <header className="board-header">
        <div>
          <h1 className="board-title">
            <span className="gradient-text">Shipri</span>
          </h1>
          <p className="board-subtitle">
            End-to-End Encrypted Peer File Board
          </p>
        </div>

        <div className="board-header-badges">
          <div className="connection-banner" role="status" aria-live="polite">
            <span
              className="pulse-dot"
              style={{
                backgroundColor: isConnected ? '#00F5D4' : '#ff0055',
              }}
            />
            <span>{uiState.statusAnnouncement}</span>
          </div>

          {uiState.roomId && (uiState.selectedPath?.relayed || uiState.selectedPath?.isRelay) ? (
            <div className="relay-pill" aria-label="TURN relay active">
              TURN Relay (throughput may be capped)
            </div>
          ) : uiState.roomId && uiState.peerReady && uiState.selectedPath?.mode === 'local_lan' ? (
            <div className="lan-pill" aria-label="Local LAN peer connection">
              Local LAN P2P
            </div>
          ) : uiState.roomId && uiState.peerReady ? (
            <div className="direct-pill" aria-label="Direct peer connection">
              Direct P2P
            </div>
          ) : null}

          {uiState.roomId && uiState.peerReady && uiState.safetyFingerprint ? (
            <div
              className="safety-fingerprint-wrap"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setSafetyInfoOpen(false);
                }
              }}
            >
              <button
                type="button"
                className="safety-pill"
                aria-expanded={safetyInfoOpen}
                aria-controls="safety-fingerprint-popover"
                aria-label={`Encryption safety fingerprint ${uiState.safetyFingerprint.display}`}
                title="Compare with the other peer to verify end-to-end encryption without interception."
                onClick={() => setSafetyInfoOpen((open) => !open)}
              >
                {uiState.safetyFingerprint.display}
              </button>
              {safetyInfoOpen ? (
                <div
                  id="safety-fingerprint-popover"
                  className="safety-popover"
                  role="region"
                  aria-label="Safety fingerprint verification"
                >
                  <p className="safety-popover-copy">
                    Compare these 4 symbols and 4-character code with the other peer.
                    Matching values verify end-to-end encryption with no active
                    interception.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {uiState.errorBanner ? (
        <section className="board-alert" role="alert" aria-live="assertive">
          <div className="board-alert-copy">
            <strong>{uiState.errorBanner.title}:</strong>{' '}
            <span>{uiState.errorBanner.message}</span>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => activeController?.dismissError()}
          >
            Dismiss
          </button>
        </section>
      ) : null}

      {!uiState.roomId ? (
        <section className="board-entry" aria-label="Enter an encrypted room">
          <h2 className="board-section-title">Start or Join a Room</h2>
          <p className="board-section-note">
            Encryption keys are agreed between browsers and stay in browser
            memory. Neither peer holds a permanent sender or
            receiver role.
          </p>
          <div className="board-entry-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={!isConnected}
              onClick={() => void activeController?.createRoom()}
            >
              Create Room
            </button>

            <form className="board-join-form" onSubmit={handleJoinSubmit}>
              <label className="sr-only" htmlFor="board-join-input">
                Room ID or invite link
              </label>
              <input
                id="board-join-input"
                type="text"
                className="room-id-input"
                placeholder="K7M9P or https://.../K7M9P"
                value={joinInput}
                onChange={(event) => setJoinInput(normalizeJoinInputValue(event.target.value))}
                disabled={!isConnected}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className="btn-secondary"
                disabled={!isConnected || joinInput.trim() === ''}
              >
                Join Room
              </button>
            </form>
          </div>

          {Array.isArray(uiState.nearbyRooms) && uiState.nearbyRooms.length > 0 ? (
            <section
              className="nearby-list-section"
              aria-label="Rooms on this network"
            >
              <div className="nearby-list-header">
                <h3 className="nearby-list-title">Rooms on this network</h3>
                <span className="board-section-note">
                  One-click encrypted join for rooms shared on this local network.
                </span>
              </div>
              <ul className="nearby-room-list">
                {uiState.nearbyRooms.map((room) => (
                  <li key={room.roomId} className="nearby-room-item">
                    <strong className="nearby-room-code">{room.roomId}</strong>
                    <button
                      type="button"
                      className="btn-primary nearby-join-btn"
                      aria-label={`Join nearby room ${room.roomId}`}
                      disabled={!isConnected}
                      onClick={() => void activeController?.joinNearbyRoom(room.roomId)}
                    >
                      Join
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <footer className="entry-seo-footer" aria-label="About Shipri">
            <ul className="entry-seo-list">
              <li>Direct browser-to-browser WebRTC P2P transfers</li>
              <li>Hybrid ECDH P-256 + ML-KEM-768 and AES-256-GCM E2EE</li>
              <li>Zero server file storage or accounts</li>
            </ul>
          </footer>
        </section>
      ) : (
        <>
          <section className="board-room-bar" aria-label="Active room controls">
            <div className="board-room-meta">
              <span className="status-label">Room</span>
              <button
                type="button"
                className="board-room-id-btn"
                aria-label={`Copy room code ${uiState.roomId}`}
                title="Click to copy room code"
                onClick={() => void activeController?.copyRoomCode()}
              >
                <strong className="board-room-id">{uiState.roomId}</strong>
              </button>
              {uiState.codeCopyFeedback ? (
                <span className="board-code-copied" role="status" aria-live="polite">
                  {uiState.codeCopyFeedback}
                </span>
              ) : null}
              <span className="board-peer-pill">
                {formatPeerBanner(uiState, graceNowMs)}
              </span>
            </div>

            <div className="board-room-actions">
              {showShareControls ? (
                <>
                  {uiState.canNativeShare ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void activeController?.shareRoomLink()}
                    >
                      Share
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void activeController?.copyShareLink()}
                  >
                    {uiState.copyFeedback ?? 'Copy Share Link'}
                  </button>
                  <button
                    ref={qrToggleRef}
                    type="button"
                    className="btn-secondary"
                    aria-expanded={uiState.qrVisible}
                    aria-controls="room-qr-panel"
                    onClick={() => activeController?.toggleQrCode()}
                  >
                    {uiState.qrVisible ? 'Hide QR Code' : 'Show QR Code'}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="btn-secondary btn-danger"
                onClick={() => activeController?.leaveRoom()}
              >
                Leave Room
              </button>
            </div>

            {uiState.canToggleNearbyVisibility ? (
              <div className="nearby-visibility-row">
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(uiState.nearbyDiscoverable)}
                  aria-describedby="nearby-visibility-hint"
                  className={`nearby-toggle-btn${
                    uiState.nearbyDiscoverable ? ' nearby-toggle-btn--on' : ''
                  }`}
                  onClick={() =>
                    activeController?.setNearbyVisibility(!uiState.nearbyDiscoverable)
                  }
                >
                  <span className="nearby-toggle-track" aria-hidden="true">
                    <span className="nearby-toggle-thumb" />
                  </span>
                  <span>Visible on this network</span>
                </button>
                <p id="nearby-visibility-hint" className="nearby-visibility-hint">
                  Off by default. Anyone on this network (including shared Wi-Fi or CGNAT) can join while enabled.
                </p>
              </div>
            ) : null}
          </section>

          {uiState.copyFallback ? (
            <section
              className="copy-fallback-bar"
              role="region"
              aria-label="Manual copy fallback"
            >
              <label className="copy-fallback-label" htmlFor="copy-fallback-input">
                Clipboard unavailable. Copy {uiState.copyFallback.label.toLowerCase()}:
              </label>
              <input
                id="copy-fallback-input"
                type="text"
                readOnly
                className="room-id-input copy-fallback-input"
                value={uiState.copyFallback.value}
                onFocus={(event) => event.target.select()}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => activeController?.dismissCopyFallback()}
              >
                Dismiss
              </button>
            </section>
          ) : null}

          {uiState.qrVisible && qrPayload ? (
            <section
              id="room-qr-panel"
              className="qr-panel"
              aria-label="Room invite QR code"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  activeController?.toggleQrCode(false);
                  qrToggleRef.current?.focus();
                }
              }}
            >
              <svg
                viewBox={qrPayload.viewBox}
                role="img"
                aria-label="Room invite QR code"
                className="qr-svg"
              >
                <rect width="100%" height="100%" fill="#ffffff" />
                <path d={qrPayload.path} fill="#0d0f12" />
              </svg>
              <div className="qr-panel-copy">
                <strong>Offline Room Invite QR</strong>
                <p>
                  Generated locally in your browser. The room URL contains no
                  encryption key and is never sent to an external QR service.
                </p>
              </div>
            </section>
          ) : null}

          {!uiState.capability.supported ? (
            <section className="board-notice" role="status">
              <strong>Direct file saving unavailable:</strong>{' '}
              <span>{uiState.capability.guidance}</span>
            </section>
          ) : null}

          <section className="board-columns" aria-label="Shared file board">
            <div
              className="board-panel"
              onDragEnter={(event) => {
                event.preventDefault();
                if (event.dataTransfer) {
                  event.dataTransfer.dropEffect = 'copy';
                }
                setDragOver(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                if (event.dataTransfer) {
                  event.dataTransfer.dropEffect = 'copy';
                }
                setDragOver(true);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                  setDragOver(false);
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDragOver(false);
                void extractFilesFromDataTransfer(event.dataTransfer).then(
                  (files) => {
                    if (!files || files.length === 0) {
                      activeController?.reportEmptyDrop?.();
                      return;
                    }
                    handleFileSelection(files);
                  },
                );
              }}
            >
              <div className="board-panel-header">
                <h2 className="board-section-title">Shared by you</h2>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => fileInputRef.current?.click()}
                >
                  Choose Files
                </button>
              </div>

              <div
                role="button"
                tabIndex={0}
                className={`board-dropzone${dragOver ? ' board-dropzone--active' : ''}`}
                aria-label="Drop local files here or press Enter to add files"
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={handleDropzoneKeyDown}
              >
                <span>
                  Drop files or folders here or press Enter to share local
                  references (files stay in your browser until requested)
                </span>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                aria-label="Select local files to share"
                onChange={(event) => {
                  handleFileSelection(event.target.files);
                  event.target.value = '';
                }}
              />

              {uiState.localFiles.length === 0 ? (
                <p className="board-empty">No local files shared yet.</p>
              ) : (
                <ul className="file-list">
                  {uiState.localFiles.map((file) => (
                    <li key={file.fileId} className="file-card">
                      <div className="file-card-meta">
                        <strong className="file-card-name">{file.fileName}</strong>
                        <span className="file-card-details">
                          {formatBinaryBytes(file.fileSize)}
                          {file.fileType ? ` - ${file.fileType}` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn-secondary btn-danger"
                        aria-label={`Remove ${file.fileName}`}
                        onClick={() =>
                          void activeController?.removeLocalFile(file.fileId)
                        }
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="board-panel">
              <div className="board-panel-header">
                <h2 className="board-section-title">Available from peer</h2>
                <div className="board-panel-header-actions">
                  {(() => {
                    const queuedIds = new Set(
                      Array.isArray(uiState.queuedFileIds)
                        ? uiState.queuedFileIds
                        : [],
                    );
                    const eligibleCount = uiState.remoteFiles.filter(
                      (file) =>
                        file.availability === 'available' &&
                        uiState.peerReady &&
                        uiState.capability?.supported &&
                        !file.insufficientStorage &&
                        !file.exceedsProtocolLimit &&
                        !file.exceedsModeLimit &&
                        !queuedIds.has(file.fileId),
                    ).length;
                    return eligibleCount >= 2 ? (
                      <button
                        type="button"
                        className="btn-secondary board-download-all-btn"
                        onClick={() =>
                          void activeController?.downloadAllRemoteFiles()
                        }
                      >
                        Download All
                      </button>
                    ) : null;
                  })()}
                  <span className="status-label">{uiState.remoteSyncState}</span>
                </div>
              </div>

              {uiState.capability?.supported ? (
                <p className="board-inline-hint">
                  {uiState.capability.mode === 'opfs-download'
                    ? 'Browser storage streaming active (OPFS). Files save automatically or via Save File when complete. '
                    : uiState.capability.mode === 'blob-download'
                      ? 'Browser compatibility download active (up to 256 MiB per file). Tap Save File when complete if your browser does not save automatically. '
                      : 'Direct-to-disk saving active. '}
                  {uiState.capability.mode === 'opfs-download' &&
                  typeof uiState.storageEstimate?.availableBytes === 'number'
                    ? `Estimated browser storage quota: ${formatBinaryBytes(
                        uiState.storageEstimate.availableBytes,
                      )}.`
                    : uiState.capability.mode !== 'blob-download' &&
                        uiState.capability.maxProtocolFileSizeBytes
                      ? `Protocol file size limit: ${formatBinaryBytes(
                          uiState.capability.maxProtocolFileSizeBytes,
                        )}.`
                      : null}
                </p>
              ) : null}

              {uiState.downloadQueueCount > 0 ? (
                <div className="board-queue-bar" role="status" aria-live="polite">
                  <span>Queued: {uiState.downloadQueueCount}</span>
                  <button
                    type="button"
                    className="btn-secondary board-clear-queue-btn"
                    onClick={() => activeController?.clearDownloadQueue()}
                  >
                    Clear Queue
                  </button>
                </div>
              ) : uiState.hasActiveIncomingDownload ? (
                <p className="board-inline-hint">
                  Click additional files to queue them for sequential download.
                </p>
              ) : null}

              {uiState.remoteFiles.length === 0 ? (
                <p className="board-empty">
                  {uiState.peerState === 'waiting_for_peer'
                    ? 'Waiting for peer to connect and share files.'
                    : 'No files advertised by remote peer yet.'}
                </p>
              ) : (
                <ul className="file-list">
                  {uiState.remoteFiles.map((file) => {
                    const queuedIds = new Set(
                      Array.isArray(uiState.queuedFileIds)
                        ? uiState.queuedFileIds
                        : [],
                    );
                    const isQueued = queuedIds.has(file.fileId);
                    const isAvailable =
                      file.availability === 'available' && uiState.peerReady;
                    const limitBlocked = Boolean(
                      file.insufficientStorage ||
                        file.exceedsProtocolLimit ||
                        file.exceedsModeLimit,
                    );
                    const disabled =
                      !isAvailable ||
                      !uiState.capability.supported ||
                      limitBlocked ||
                      isQueued;
                    const buttonLabel = isQueued
                      ? 'Queued'
                      : uiState.hasActiveIncomingDownload
                        ? 'Queue'
                        : 'Download';
                    return (
                      <li key={file.fileId} className="file-card">
                        <div className="file-card-meta">
                          <strong className="file-card-name">
                            {file.fileName}
                          </strong>
                          <span className="file-card-details">
                            {formatBinaryBytes(file.fileSize)}
                            {file.availability === 'unavailable_reconnecting'
                              ? ' - Unavailable (peer reconnecting)'
                              : ' - Available'}
                          </span>
                          {file.limitGuidance ? (
                            <span className="file-card-warning">
                              {file.limitGuidance}
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="btn-primary board-download-btn"
                          aria-label={`Download ${file.fileName}`}
                          disabled={disabled}
                          onClick={() => {
                            void activeController?.downloadRemoteFile(
                              file.fileId,
                            );
                          }}
                        >
                          {buttonLabel}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>

          <section
            className="board-transfers"
            aria-label="Active and recent transfers"
          >
            <div className="board-panel-header">
              <h2 className="board-section-title">Transfers</h2>
              {uiState.transfers.some(
                (transfer) =>
                  transfer.state === 'completed' ||
                  transfer.state === 'cancelled' ||
                  transfer.state === 'failed' ||
                  transfer.state === 'rejected',
              ) ? (
                <button
                  type="button"
                  className="btn-secondary board-clear-finished-btn"
                  onClick={() => activeController?.clearFinishedTransfers()}
                >
                  Clear finished
                </button>
              ) : null}
            </div>
            {uiState.transfers.length === 0 ? (
              <p className="board-empty">No transfers started yet.</p>
            ) : (
              <ul className="transfer-list">
                {uiState.transfers.map((transfer) => {
                  const isActive = transfer.state === 'active';
                  const isPaused = transfer.state === 'paused_by_user';
                  const isTerminal =
                    transfer.state === 'completed' ||
                    transfer.state === 'cancelled' ||
                    transfer.state === 'failed' ||
                    transfer.state === 'rejected';
                  const etaLabel = formatEta(transfer.etaSeconds);
                  return (
                    <li key={transfer.transferId} className="transfer-row">
                      <div className="transfer-row-top">
                        <div className="transfer-title-group">
                          <span className="transfer-dir-badge">
                            {transfer.directionLabel === 'sending'
                              ? 'Sending'
                              : 'Downloading'}
                          </span>
                          <strong className="file-card-name">
                            {transfer.fileName}
                          </strong>
                        </div>
                        <span className="transfer-state-label">
                          {formatTransferStateLabel(transfer)}
                        </span>
                      </div>

                      <div
                        className="transfer-progress-track"
                        role="progressbar"
                        aria-label={`Transfer progress for ${transfer.fileName}`}
                        aria-valuenow={Math.round(transfer.progressPercent)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className="transfer-progress-fill"
                          style={{
                            width: `${Math.min(100, Math.max(0, transfer.progressPercent))}%`,
                          }}
                        />
                      </div>

                      <div className="transfer-row-bottom">
                        <span className="file-card-details">
                          {formatBinaryBytes(transfer.bytesTransferred)} /{' '}
                          {formatBinaryBytes(transfer.totalBytes)} (
                          {Math.round(transfer.progressPercent)}%)
                          {transfer.bytesPerSecond > 0
                            ? ` - ${formatBinaryBytes(transfer.bytesPerSecond)}/s`
                            : ''}
                          {etaLabel ? ` - ${etaLabel}` : ''}
                        </span>

                        <div className="transfer-controls">
                          {transfer.state === 'completed' &&
                          transfer.downloadUrl ? (
                            <a
                              href={transfer.downloadUrl}
                              download={transfer.fileName}
                              className="btn-primary board-save-link"
                              aria-label={`Save ${transfer.fileName}`}
                            >
                              Save File
                            </a>
                          ) : null}
                          {isActive ? (
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() =>
                                activeController?.pauseTransfer(
                                  transfer.transferId,
                                )
                              }
                            >
                              Pause
                            </button>
                          ) : null}
                          {isPaused ? (
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() =>
                                void activeController?.resumeTransfer(
                                  transfer.transferId,
                                )
                              }
                            >
                              Resume
                            </button>
                          ) : null}
                          {!isTerminal ? (
                            <button
                              type="button"
                              className="btn-secondary btn-danger"
                              onClick={() =>
                                void activeController?.cancelTransfer(
                                  transfer.transferId,
                                )
                              }
                            >
                              Cancel
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}
