import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { AppError } from '../../core/src/errors.mjs';

function blobPath(blobDir, sha256) {
  return join(blobDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

export async function storeIncomingStream(stream, {
  blobDir,
  tempDir,
  maxBytes,
  mediaType = 'application/octet-stream'
}) {
  await mkdir(blobDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  const tempPath = join(tempDir, `upload-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const output = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
  // Opening the file and pending writes can finish after input rejection.
  // Observe errors from the start, and remove the file only after close.
  let writeError;
  output.on('error', error => { writeError ??= error; });
  const closed = new Promise(resolve => output.once('close', resolve));
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of stream) {
      if (writeError) throw writeError;
      size += chunk.length;
      if (size > maxBytes) {
        throw new AppError('upload_too_large', `Файл превышает допустимый размер ${maxBytes} байт.`, 413);
      }
      hash.update(chunk);
      if (!output.write(chunk)) await once(output, 'drain');
    }
    output.end();
    await closed;
    if (writeError) throw writeError;
    const sha256 = hash.digest('hex');
    const storagePath = blobPath(blobDir, sha256);
    await mkdir(dirname(storagePath), { recursive: true });
    try {
      await rename(tempPath, storagePath);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await rm(tempPath, { force: true });
    }
    const actual = await stat(storagePath);
    if (actual.size !== size) {
      throw new AppError('blob_size_mismatch', 'Размер сохранённого файла не совпал с принятым потоком.', 500);
    }
    return { sha256, sizeBytes: size, storagePath, mediaType };
  } catch (error) {
    output.destroy();
    await closed;
    await rm(tempPath, { force: true });
    throw error;
  }
}

export async function storeGeneratedFile(sourcePath, {
  blobDir,
  mediaType = 'application/octet-stream'
}) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(sourcePath)) {
    size += chunk.length;
    hash.update(chunk);
  }
  const sha256 = hash.digest('hex');
  const storagePath = blobPath(blobDir, sha256);
  await mkdir(dirname(storagePath), { recursive: true });
  try {
    await copyFile(sourcePath, storagePath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const actual = await stat(storagePath);
  if (actual.size !== size) {
    throw new AppError('blob_size_mismatch', 'Размер сформированного файла не совпал с сохранённым.', 500);
  }
  return { sha256, sizeBytes: size, storagePath, mediaType };
}
