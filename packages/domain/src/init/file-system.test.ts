import { describe, it, expect } from "bun:test";
import * as path from "path";
import type { FsLike, FsStats } from "../interfaces/fs-like";
import { createFileIfNotExists } from "./file-system";

const EXISTING_FILE_PATH = "/project/config.yaml";
const ORIGINAL_CONTENT = "mode: strict\n";

interface FakeFs extends FsLike {
  files: Map<string, string>;
  directories: Set<string>;
  mkdirCalls: Array<{ path: string; options?: { recursive?: boolean } }>;
}

function createFakeFs(initialFiles: Record<string, string> = {}): FakeFs {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const directories = new Set<string>();
  const mkdirCalls: Array<{ path: string; options?: { recursive?: boolean } }> = [];

  for (const filePath of Object.keys(initialFiles)) {
    const parts = path.dirname(filePath).split("/");
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (dir) directories.add(dir);
    }
  }

  function enoent(op: string, target: string): never {
    throw Object.assign(new Error(`ENOENT: no such file or directory, ${op} '${target}'`), {
      code: "ENOENT",
    });
  }

  return {
    files,
    directories,
    mkdirCalls,
    async readFile(filePath: string, _encoding: BufferEncoding): Promise<string> {
      const content = files.get(filePath);
      if (content === undefined) enoent("open", filePath);
      return content;
    },
    async writeFile(filePath: string, data: string | Buffer): Promise<void> {
      const parentDir = path.dirname(filePath);
      if (!directories.has(parentDir)) {
        enoent("open", filePath);
      }
      files.set(filePath, typeof data === "string" ? data : data.toString("utf-8"));
    },
    async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<string | undefined> {
      mkdirCalls.push({ path: dirPath, options });
      directories.add(dirPath);
      if (options?.recursive) {
        const parts = dirPath.split("/");
        for (let i = 1; i <= parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          if (dir) directories.add(dir);
        }
      }
      return undefined;
    },
    async readdir(dirPath: string): Promise<string[]> {
      if (!directories.has(dirPath)) enoent("scandir", dirPath);
      return [];
    },
    async stat(target: string): Promise<FsStats> {
      if (files.has(target)) return { isFile: () => true, isDirectory: () => false };
      if (directories.has(target)) return { isFile: () => false, isDirectory: () => true };
      enoent("stat", target);
    },
    async access(target: string): Promise<void> {
      if (!files.has(target) && !directories.has(target)) enoent("access", target);
    },
    async unlink(filePath: string): Promise<void> {
      if (!files.has(filePath)) enoent("unlink", filePath);
      files.delete(filePath);
    },
    async copyFile(src: string, dest: string): Promise<void> {
      const content = files.get(src);
      if (content === undefined) enoent("copyFile", src);
      files.set(dest, content);
    },
    async exists(target: string): Promise<boolean> {
      return files.has(target) || directories.has(target);
    },
    async rm(target: string): Promise<void> {
      files.delete(target);
      directories.delete(target);
    },
  };
}

describe("createFileIfNotExists", () => {
  it("refuses an existing file and leaves its content unchanged", async () => {
    const fakeFs = createFakeFs({ [EXISTING_FILE_PATH]: ORIGINAL_CONTENT });

    await expect(
      createFileIfNotExists(EXISTING_FILE_PATH, "mode: loose\n", false, fakeFs)
    ).rejects.toThrow(`File already exists: ${EXISTING_FILE_PATH}`);

    expect(fakeFs.files.get(EXISTING_FILE_PATH)).toBe(ORIGINAL_CONTENT);
  });

  it("replaces an existing file when overwrite is true", async () => {
    const fakeFs = createFakeFs({ [EXISTING_FILE_PATH]: ORIGINAL_CONTENT });
    const replacement = "mode: loose\n";

    await createFileIfNotExists(EXISTING_FILE_PATH, replacement, true, fakeFs);

    expect(fakeFs.files.get(EXISTING_FILE_PATH)).toBe(replacement);
  });

  it("creates the parent folder before writing a new file", async () => {
    const fakeFs = createFakeFs();
    const targetDir = "/project/nested/rules";
    const targetFile = `${targetDir}/guide.mdc`;
    const body = "# Guide\n";

    await createFileIfNotExists(targetFile, body, false, fakeFs);

    expect(fakeFs.mkdirCalls).toEqual([{ path: targetDir, options: { recursive: true } }]);
    expect(fakeFs.directories.has(targetDir)).toBe(true);
    expect(fakeFs.files.get(targetFile)).toBe(body);
  });
});
