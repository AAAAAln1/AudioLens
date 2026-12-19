declare module "@ffmpeg/core" {
  export interface FFmpegCore {
    readonly FS: {
      readonly filesystems: { readonly WORKERFS: unknown };
      mkdir(path: string): void;
      rmdir(path: string): void;
      mount(type: unknown, options: { blobs: { name: string; data: Blob }[] }, path: string): void;
      unmount(path: string): void;
      readFile(path: string): Uint8Array<ArrayBuffer>;
      writeFile(path: string, bytes: Uint8Array): void;
      unlink(path: string): void;
      stat(path: string): { size: number };
    };
    exec(...args: string[]): number;
    ffprobe(...args: string[]): number;
    reset(): void;
    setLogger(handler: (event: { type: string; message: string }) => void): void;
    setProgress(handler: (event: { progress: number; time: number }) => void): void;
  }
  export default function createFFmpegCore(options: { mainScriptUrlOrBlob: string }): Promise<FFmpegCore>;
}
