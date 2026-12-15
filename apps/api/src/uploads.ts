import { lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

const reference = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The host provisions this directory for the API and coordinator, outside all backup and snapshot policies. */
export class TransientUploads {
  private constructor(private readonly directory: string, readonly generation: string) {}

  static async open(directory: string, generation: string): Promise<TransientUploads> {
    if (!isAbsolute(directory)) throw new Error("The transient upload path must be absolute");
    if (!reference.test(generation)) throw new Error("The transient upload generation must be a UUID");
    const info = await lstat(directory);
    if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
      throw new Error("The transient upload directory must be private");
    }
    return new TransientUploads(directory, generation);
  }

  createReference(): string {
    return `${this.generation}:${randomUUID()}`;
  }

  owns(ref: string | null): boolean {
    return !!ref && ref.startsWith(`${this.generation}:`) && reference.test(ref.slice(37));
  }

  private path(ref: string) {
    if (!this.owns(ref)) throw new Error("Invalid upload storage reference");
    return join(this.directory, ref.replace(":", "."));
  }

  async write(ref: string, ciphertext: Buffer): Promise<void> {
    const file = await open(this.path(ref), "wx", 0o600);
    try {
      await file.writeFile(ciphertext);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async read(ref: string): Promise<Buffer | null> {
    if (!this.owns(ref)) return null;
    try {
      return await readFile(this.path(ref));
    } catch (error) {
      if (!missing(error)) throw error;
      return null;
    }
  }

  async remove(ref: string): Promise<void> {
    try {
      await unlink(this.path(ref));
    } catch (error) {
      if (!missing(error)) throw error;
      // Confirm that the owning directory is still available when the object is absent.
      if (!(await lstat(this.directory)).isDirectory()) throw error;
    }
  }

  async *oldObjects(before: number): AsyncGenerator<string> {
    for (const name of await readdir(this.directory)) {
      const version = name.replace(".", ":");
      if (!this.owns(version)) continue;
      try {
        const info = await lstat(this.path(version));
        if (info.isFile() && info.mtimeMs <= before) yield version;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }
}
