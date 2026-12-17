/**
 * Check if a file is likely a text file (simple heuristic)
 */
export function isTextFile(fileName: string): boolean {
  const textExtensions = [
    ".ts",
    ".js",
    ".tsx",
    ".jsx",
    ".json",
    ".md",
    ".txt",
    ".yml",
    ".yaml",
    ".xml",
    ".html",
    ".css",
    ".scss",
    ".less",
    ".py",
    ".java",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".php",
    ".rb",
    ".go",
    ".rs",
    ".sh",
    ".bash",
    ".zsh",
    ".sql",
    ".toml",
    ".ini",
    ".conf",
    ".config",
  ];

  const binaryExtensions = [
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".bmp",
    ".ico",
    ".svg",
    ".pdf",
    ".zip",
    ".tar",
    ".gz",
    ".rar",
    ".7z",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".bin",
    ".o",
    ".obj",
    ".a",
    ".lib",
  ];

  const ext = fileName.toLowerCase().substring(fileName.lastIndexOf("."));

  // If it's explicitly a binary extension, skip it
  if (binaryExtensions.includes(ext)) {
    return false;
  }

  // If it's a known text extension or has no extension, include it
  return textExtensions.includes(ext) || !ext;
}
