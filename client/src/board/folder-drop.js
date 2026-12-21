function readFileEntry(fileEntry) {
  return new Promise((resolve) => {
    try {
      fileEntry.file(
        (file) => resolve(file ?? null),
        () => resolve(null),
      );
    } catch {
      resolve(null);
    }
  });
}

function readDirectoryEntriesBatch(reader) {
  return new Promise((resolve) => {
    try {
      reader.readEntries(
        (entries) =>
          resolve(
            entries && typeof entries.length === 'number'
              ? Array.from(entries)
              : [],
          ),
        () => resolve([]),
      );
    } catch {
      resolve([]);
    }
  });
}

async function collectEntryFiles(entry, output) {
  if (!entry) {
    return;
  }
  if (entry.isFile && typeof entry.file === 'function') {
    const file = await readFileEntry(entry);
    if (file) {
      output.push(file);
    }
    return;
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    while (true) {
      const batch = await readDirectoryEntriesBatch(reader);
      if (batch.length === 0) {
        break;
      }
      for (const child of batch) {
        await collectEntryFiles(child, output);
      }
    }
  }
}

async function collectHandleFiles(handle, output) {
  if (!handle) {
    return;
  }
  if (handle.kind === 'file' && typeof handle.getFile === 'function') {
    try {
      const file = await handle.getFile();
      if (file) {
        output.push(file);
      }
    } catch {
      // Ignore unreadable dropped file handles
    }
    return;
  }
  if (handle.kind === 'directory') {
    try {
      if (typeof handle.values === 'function') {
        for await (const child of handle.values()) {
          await collectHandleFiles(child, output);
        }
      } else if (typeof handle.entries === 'function') {
        for await (const [, child] of handle.entries()) {
          await collectHandleFiles(child, output);
        }
      }
    } catch {
      // Ignore unreadable directory handles
    }
  }
}

/**
 * Extracts files from a drag-and-drop DataTransfer, synchronously capturing
 * getAsFileSystemHandle() (Chromium) and webkitGetAsEntry() / getAsFile()
 * (Safari/Firefox) in the drop tick before recursively expanding folders.
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {Promise<File[]>}
 */
export async function extractFilesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) {
    return [];
  }

  // Capture all items and handles synchronously before any await clears the drag store.
  const rawItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const fallbackFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  const captured = [];

  for (const item of rawItems) {
    if (!item || (item.kind && item.kind !== 'file')) {
      continue;
    }

    let handlePromise = null;
    if (typeof item.getAsFileSystemHandle === 'function') {
      try {
        const result = item.getAsFileSystemHandle();
        if (result) {
          handlePromise = Promise.resolve(result).catch(() => null);
        }
      } catch {
        handlePromise = null;
      }
    }

    let entry = null;
    if (typeof item.webkitGetAsEntry === 'function') {
      try {
        entry = item.webkitGetAsEntry() ?? null;
      } catch {
        entry = null;
      }
    }

    let directFile = null;
    if (typeof item.getAsFile === 'function') {
      try {
        directFile = item.getAsFile() ?? null;
      } catch {
        directFile = null;
      }
    }

    if (handlePromise || entry || directFile) {
      captured.push({ handlePromise, entry, directFile });
    }
  }

  if (captured.length > 0) {
    const collected = [];
    for (const item of captured) {
      if (item.handlePromise) {
        const handle = await item.handlePromise;
        if (handle && (handle.kind === 'file' || handle.kind === 'directory')) {
          await collectHandleFiles(handle, collected);
          continue;
        }
      }
      if (item.entry) {
        await collectEntryFiles(item.entry, collected);
        continue;
      }
      if (item.directFile) {
        collected.push(item.directFile);
      }
    }
    return collected;
  }

  return fallbackFiles;
}
