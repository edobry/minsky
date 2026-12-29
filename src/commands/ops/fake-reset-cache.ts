import { createMockFilesystem } from "../../utils/test-utils/mocking";
import type { ResetCacheIo } from "./reset-store";

/** An isolated directory below the actual descriptor, ownership and publication checks. */
export class FakeResetCache implements ResetCacheIo {
  readonly dir = "/mock/conductor";
  readonly uid = 4;
  readonly files = createMockFilesystem({}, new Set([this.dir])).files;
  private readonly modes = new Map<string, number>();
  private readonly descriptors = new Map<number, string>();
  private serial = 0;

  private path(fd: number) {
    const name = this.descriptors.get(fd);
    if (!name) throw new Error("Unknown cache descriptor");
    return name;
  }

  realpath(path: string) {
    return path;
  }

  lstat(path: string) {
    const directory = path === this.dir;
    if (!directory && !this.files.has(path))
      throw Object.assign(new Error("Missing test file"), { code: "ENOENT" });
    return {
      uid: this.uid,
      nlink: 1,
      isFile: () => !directory,
      isDirectory: () => directory,
      mode: directory ? 0o700 : (this.modes.get(path) ?? 0),
      size: Buffer.byteLength(this.files.get(path) ?? ""),
    };
  }

  open(path: string, _flags: number, mode?: number) {
    if (mode !== undefined) {
      if (this.files.has(path)) throw new Error("Existing private file");
      this.files.set(path, "");
      this.modes.set(path, mode);
    }
    this.lstat(path);
    const fd = ++this.serial;
    this.descriptors.set(fd, path);
    return fd;
  }

  fstat(fd: number) {
    return this.lstat(this.path(fd));
  }

  read(fd: number, buffer: Uint8Array, offset: number) {
    const bytes = Buffer.from(this.files.get(this.path(fd)) ?? "").subarray(offset);
    buffer.set(bytes, offset);
    return bytes.length;
  }

  write(fd: number, content: string) {
    this.files.set(this.path(fd), content);
  }

  sync(fd: number) {
    this.path(fd);
  }

  close(fd: number) {
    this.descriptors.delete(fd);
  }

  rename(from: string, to: string) {
    this.modes.set(to, this.lstat(from).mode);
    this.files.set(to, this.files.get(from) ?? "");
    this.unlink(from);
  }

  unlink(path: string) {
    this.files.delete(path);
    this.modes.delete(path);
  }

  nonce() {
    return String(this.serial);
  }
}
