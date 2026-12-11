import { describe, expect, it, vi } from 'vitest';
import {
  MEMBER_ID_BYTES,
  ROOM_KEY_BYTES,
  SESSION_STORAGE_PREFIX,
  createFragmentKeyLifecycle,
  decodeMasterKey,
  extractAndStripFragmentKey,
  generateMasterKey,
  generateMemberId,
} from '../src/crypto/fragment-key.js';
import { buildRoomShareUrl } from '../src/crypto/room-auth.js';

function createMockSessionStorage() {
  const map = new Map();
  return {
    getItem: vi.fn((key) => (map.has(key) ? map.get(key) : null)),
    setItem: vi.fn((key, value) => {
      map.set(key, String(value));
    }),
    removeItem: vi.fn((key) => {
      map.delete(key);
    }),
    snapshot: () => Object.fromEntries(map.entries()),
  };
}

describe('URL fragment key lifecycle (ticket [44])', () => {
  it('generates a 256-bit master key and 16-byte memberId and builds fragment-only share links', () => {
    const first = generateMasterKey();
    const second = generateMasterKey();

    expect(first.masterKeyBytes).toBeInstanceOf(Uint8Array);
    expect(first.masterKeyBytes.byteLength).toBe(ROOM_KEY_BYTES);
    expect(first.masterKeyBase64Url).toHaveLength(43);
    expect(first.masterKeyBase64Url).not.toBe(second.masterKeyBase64Url);
    expect(decodeMasterKey(first.masterKeyBase64Url)).toEqual(
      first.masterKeyBytes,
    );

    const memberId = generateMemberId();
    expect(memberId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(MEMBER_ID_BYTES).toBe(16);

    const shareUrl = buildRoomShareUrl({
      origin: 'https://shipri.app',
      roomId: 'K28KD',
      masterKeyBase64Url: first.masterKeyBase64Url,
    });
    expect(shareUrl).toBe(
      `https://shipri.app/room/K28KD#key=${first.masterKeyBase64Url}`,
    );
  });

  it('extracts #key= from location.hash and immediately strips it via window.history.replaceState', () => {
    const { masterKeyBase64Url, masterKeyBytes } = generateMasterKey();
    const locationObj = {
      origin: 'https://shipri.app',
      pathname: '/room/K28KD',
      search: '',
      hash: `#key=${masterKeyBase64Url}`,
    };
    const historyObj = {
      replaceState: vi.fn((_state, _title, nextUrl) => {
        locationObj.hash = '';
        locationObj.pathname = nextUrl;
      }),
    };

    const result = extractAndStripFragmentKey({ locationObj, historyObj });
    expect(result.ok).toBe(true);
    expect(result.masterKeyBase64Url).toBe(masterKeyBase64Url);
    expect(result.masterKeyBytes).toEqual(masterKeyBytes);
    expect(historyObj.replaceState).toHaveBeenCalledTimes(1);
    expect(historyObj.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/room/K28KD',
    );
    expect(locationObj.hash).toBe('');
  });

  it('caches key in tab-scoped sessionStorage[roomId] for reload recovery and wipes on leave, terminal error, or reset', () => {
    const storage = createMockSessionStorage();
    const { masterKeyBase64Url } = generateMasterKey();
    const locationObj = {
      origin: 'https://shipri.app',
      pathname: '/room/K39S3',
      search: '',
      hash: `#key=${masterKeyBase64Url}`,
    };
    const historyObj = {
      replaceState: vi.fn(() => {
        locationObj.hash = '';
      }),
    };

    const lifecycle = createFragmentKeyLifecycle({
      storage,
      locationObj,
      historyObj,
    });

    // Initial join extracts, strips fragment, and caches in sessionStorage
    const joined = lifecycle.resolveForRoom('K39S3');
    expect(joined.ok).toBe(true);
    expect(joined.source).toBe('fragment');
    expect(historyObj.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/room/K39S3',
    );
    const storageKey = `${SESSION_STORAGE_PREFIX}K39S3`;
    expect(storage.setItem).toHaveBeenCalledWith(
      storageKey,
      expect.any(String),
    );
    const savedMemberId = joined.memberId;

    // Simulate same-tab reload (hash is now empty, new lifecycle instance)
    const reloadedLifecycle = createFragmentKeyLifecycle({
      storage,
      locationObj,
      historyObj,
    });
    const recovered = reloadedLifecycle.resolveForRoom('K39S3');
    expect(recovered.ok).toBe(true);
    expect(recovered.source).toBe('session_storage');
    expect(recovered.masterKeyBase64Url).toBe(masterKeyBase64Url);
    expect(recovered.memberId).toBe(savedMemberId);

    // Explicit leave wipes sessionStorage and zeros in-memory bytes
    const liveBytesRef = recovered.masterKeyBytes;
    reloadedLifecycle.wipeForLeave();
    expect(storage.removeItem).toHaveBeenCalledWith(storageKey);
    expect(storage.snapshot()[storageKey]).toBeUndefined();
    expect(liveBytesRef.every((byte) => byte === 0)).toBe(true);
    expect(reloadedLifecycle.getActiveSession()).toBeNull();

    // Terminal room error also wipes sessionStorage and memory
    const created = reloadedLifecycle.createForRoom('K2K7C');
    expect(created.ok).toBe(true);
    expect(
      storage.snapshot()[`${SESSION_STORAGE_PREFIX}K2K7C`],
    ).toBeDefined();
    reloadedLifecycle.handleTerminalRoomError('ROOM_NOT_FOUND');
    expect(
      storage.snapshot()[`${SESSION_STORAGE_PREFIX}K2K7C`],
    ).toBeUndefined();
    expect(reloadedLifecycle.getActiveSession()).toBeNull();

    // Explicit session reset wipes cached key
    const created2 = reloadedLifecycle.createForRoom('K2PFV');
    expect(created2.ok).toBe(true);
    reloadedLifecycle.reset();
    expect(
      storage.snapshot()[`${SESSION_STORAGE_PREFIX}K2PFV`],
    ).toBeUndefined();
    expect(reloadedLifecycle.getActiveSession()).toBeNull();
  });

  it('fails safely on missing, malformed, corrupted, or query-leaked keys without logging key material', () => {
    const storage = createMockSessionStorage();
    const malformedFragment = 'not-a-valid-32-byte-secret-value!!!';

    // Malformed fragment still strips URL and returns safe error without echoing secret
    const badLoc = {
      origin: 'https://shipri.app',
      pathname: '/room/K2XYE',
      search: '',
      hash: `#key=${malformedFragment}`,
    };
    const badHistory = {
      replaceState: vi.fn(() => {
        badLoc.hash = '';
      }),
    };

    const badResult = extractAndStripFragmentKey({
      locationObj: badLoc,
      historyObj: badHistory,
    });
    expect(badResult.ok).toBe(false);
    expect(badResult.code).toBe('INVALID_KEY');
    expect(badHistory.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/room/K2XYE',
    );
    expect(JSON.stringify(badResult)).not.toContain(malformedFragment);

    // Query-string key leak is rejected safely
    const leakedKey = generateMasterKey().masterKeyBase64Url;
    const queryLoc = {
      origin: 'https://shipri.app',
      pathname: '/room/K2XYE',
      search: `?key=${leakedKey}`,
      hash: '',
    };
    const queryHistory = { replaceState: vi.fn() };
    const queryResult = extractAndStripFragmentKey({
      locationObj: queryLoc,
      historyObj: queryHistory,
    });
    expect(queryResult.ok).toBe(false);
    expect(queryResult.code).toBe('INSECURE_KEY_TRANSPORT');
    expect(JSON.stringify(queryResult)).not.toContain(leakedKey);

    // Missing key when neither fragment nor sessionStorage exists
    const emptyLoc = {
      origin: 'https://shipri.app',
      pathname: '/room/K2XYE',
      search: '',
      hash: '',
    };
    const lifecycle = createFragmentKeyLifecycle({
      storage,
      locationObj: emptyLoc,
      historyObj: { replaceState: vi.fn() },
    });
    const missing = lifecycle.resolveForRoom('K2XYE');
    expect(missing).toEqual({
      ok: false,
      code: 'MISSING_KEY',
      message: 'Room encryption key is missing from the link.',
    });

    // Corrupted sessionStorage entry is cleared and rejected safely
    storage.setItem(
      `${SESSION_STORAGE_PREFIX}K2XYE`,
      '{"masterKeyBase64Url":"corrupt","memberId":"bad"}',
    );
    const corrupted = lifecycle.resolveForRoom('K2XYE');
    expect(corrupted.ok).toBe(false);
    expect(corrupted.code).toBe('INVALID_KEY');
    expect(
      storage.snapshot()[`${SESSION_STORAGE_PREFIX}K2XYE`],
    ).toBeUndefined();
  });

  it('supports pre-room prepareCreation and bindCreatedRoom plus pre-generated createForRoom without regenerating a mismatched key', () => {
    const storage = createMockSessionStorage();
    const lifecycle = createFragmentKeyLifecycle({
      storage,
      locationObj: {
        origin: 'https://shipri.app',
        pathname: '/',
        search: '',
        hash: '',
      },
      historyObj: { replaceState: vi.fn() },
    });

    // Binding without pending key fails closed
    expect(lifecycle.bindCreatedRoom('K26FC').code).toBe('MISSING_KEY');

    // Creator prepares key BEFORE room:create
    const pending = lifecycle.prepareCreation();
    expect(pending.ok).toBe(true);
    expect(pending.masterKeyBytes).toBeInstanceOf(Uint8Array);
    expect(pending.masterKeyBytes.byteLength).toBe(ROOM_KEY_BYTES);
    expect(pending.masterKeyBase64Url).toHaveLength(43);

    // Server returns room:created -> bind exact pre-generated material to roomId
    const bound = lifecycle.bindCreatedRoom('K26FC');
    expect(bound.ok).toBe(true);
    expect(bound.roomId).toBe('K26FC');
    expect(bound.source).toBe('created');
    expect(bound.masterKeyBase64Url).toBe(pending.masterKeyBase64Url);
    expect(bound.masterKeyBytes).toEqual(pending.masterKeyBytes);
    expect(bound.memberId).toBe(pending.memberId);
    expect(storage.snapshot()[`${SESSION_STORAGE_PREFIX}K26FC`]).toBeDefined();

    // Direct createForRoom(roomId, pregenerated) preserves caller key material
    const manual = generateMasterKey();
    const directMember = generateMemberId();
    const direct = lifecycle.createForRoom('K2APV', {
      masterKeyBytes: manual.masterKeyBytes,
      memberId: directMember,
    });
    expect(direct.ok).toBe(true);
    expect(direct.masterKeyBase64Url).toBe(manual.masterKeyBase64Url);
    expect(direct.memberId).toBe(directMember);
  });
});
