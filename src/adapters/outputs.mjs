import fs from 'node:fs/promises';
import path from 'node:path';

export function exportDirectory(dm) {
  return fs.mkdtemp(path.join(dm.pathPolicy.workspace, 'export-'));
}

// Always deliver the immutable staged files, even when the caller also asks
// for a server-side copy. Never collect stale files from the destination.
export async function publishFiles(dm, outputs, directory) {
  if (!outputs.length) throw new Error('The converter did not produce any files');
  for (const output of outputs) {
    const stat = await fs.lstat(output);
    if (!stat.isFile() || !stat.size) throw new Error('Missing or empty output: ' + path.basename(output));
  }
  if (!directory) return outputs;
  const copied = [];
  try {
    for (const output of outputs) {
      const target = dm.pathPolicy.assertWritable(path.join(directory, path.basename(output)));
      await fs.copyFile(output, target, fs.constants.COPYFILE_EXCL);
      copied.push(target);
    }
    return copied;
  } catch (error) {
    await Promise.allSettled(copied.map(file => fs.unlink(file)));
    throw error;
  }
}
