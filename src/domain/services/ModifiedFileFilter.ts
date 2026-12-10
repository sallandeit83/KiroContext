const TEMP_SCRIPT_OR_ARTIFACT_EXTENSIONS = new Set([
  '.ps1',
  '.psm1',
  '.psd1',
  '.mjs',
  '.cjs',
  '.sql',
  '.bat',
  '.cmd',
  '.sh',
  '.bash',
  '.zsh',
  '.vbs',
  '.awk',
  '.tmp',
  '.temp',
  '.bak',
  '.log',
  '.out',
  '.pid',
]);

const TEMP_DIR_SEGMENTS = new Set(['tmp', '.tmp', 'temp', '.temp', 'scratch']);

const TEMP_FILENAME_PREFIX_RE = /^(?:tmp|temp)[._-]|^_tmp/i;

function normalizePath(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/');
}

function getExtension(fileName: string): string {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0) {
    return '';
  }
  return fileName.slice(dotIdx).toLowerCase();
}

export function isTemporaryScriptOrArtifact(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized) {
    return true;
  }

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) {
    return true;
  }

  const fileName = segments[segments.length - 1]!;
  const ext = getExtension(fileName);
  if (ext && TEMP_SCRIPT_OR_ARTIFACT_EXTENSIONS.has(ext)) {
    return true;
  }

  if (TEMP_FILENAME_PREFIX_RE.test(fileName)) {
    return true;
  }

  for (let i = 0; i < segments.length - 1; i++) {
    if (TEMP_DIR_SEGMENTS.has(segments[i]!.toLowerCase())) {
      return true;
    }
  }

  return false;
}

export function filterModifiedCodeFiles(files: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of files) {
    const normalized = normalizePath(raw);
    if (!normalized || isTemporaryScriptOrArtifact(normalized)) {
      continue;
    }
    unique.add(normalized);
  }
  return [...unique];
}
