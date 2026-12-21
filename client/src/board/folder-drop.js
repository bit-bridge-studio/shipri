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
        (entries) => resolve(Array.isArray(entries) ? entries : []),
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

/**
 * Extracts files from a drag-and-drop DataTransfer, recursively expanding dropped
 * folders via webkitGetAsEntry() while falling back cleanly to dataTransfer.files.
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {Promise<File[]>}
 */
export async function extractFilesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) {
    return [];
  }

  const rawItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = [];
  let hasEntryApi = false;

  for (const item of rawItems) {
    if (item && typeof item.webkitGetAsEntry === 'function') {
      hasEntryApi = true;
      const entry = item.webkitGetAsEntry();
      if (entry) {
        entries.push(entry);
      }
    }
  }

  if (hasEntryApi && entries.length > 0) {
    const collected = [];
    for (const entry of entries) {
      await collectEntryFiles(entry, collected);
    }
    return collected;
  }

  return dataTransfer.files ? Array.from(dataTransfer.files) : [];
}
