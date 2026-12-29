import { AxiosInstance } from 'axios';
import * as fs from 'fs';

export class StorageClient {
  private http?: AxiosInstance;
  private projectName?: string;

  constructor(private httpInstance: AxiosInstance) {
    this.http = httpInstance;
  }

  configure(projectName: string) {
    this.projectName = projectName;
  }

  async upload(
    file: Buffer | string,
    options: { filename: string; contentType: string; category: string }
  ): Promise<any> {
    if (!this.http || !this.projectName) {
      throw new Error('SDK Storage not initialized');
    }

    try {
      let fileBuffer: Buffer;
      if (typeof file === 'string') {
        fileBuffer = fs.readFileSync(file);
      } else {
        fileBuffer = file;
      }

      // 1. Get signed upload URL (local upload raw endpoint)
      const { data: uploadInfo } = await this.http.post('/api/storage/upload-url', {
        projectId: this.projectName,
        fileName: options.filename,
        mimeType: options.contentType,
        category: options.category,
      });

      // 2. Perform raw file upload
      const uploadUrl = uploadInfo.url;
      const fileId = uploadInfo.fileId;
      
      await this.http.put(uploadUrl, fileBuffer, {
        headers: { 'Content-Type': options.contentType },
      });

      // 3. Confirm upload
      const { data: confirmInfo } = await this.http.post('/api/storage/confirm', {
        fileId,
        size: fileBuffer.length,
        cdnUrl: `/api/storage/file/${fileId}`,
      });

      return confirmInfo;
    } catch (err: any) {
      console.error('[platform] Storage upload error (silent):', err.message);
      return null;
    }
  }

  /**
   * A time-limited link that works without the SDK token (for example in a browser).
   * `expiresIn` is in seconds (the API allows 60 s to 7 days; default 15 minutes).
   * Throws when the file's store cannot make signed links.
   */
  async signedUrl(fileId: string, options?: { expiresIn?: number }): Promise<string> {
    if (!this.http) throw new Error('SDK Storage not initialized');
    const params: Record<string, string | number> = { presigned: 1 };
    if (options?.expiresIn !== undefined) params.expiresIn = options.expiresIn;
    let data: any;
    try {
      ({ data } = await this.http.get(`/api/storage/file/${encodeURIComponent(fileId)}`, { params }));
    } catch (err: any) {
      if (err?.response?.data?.code === 'presign_unsupported') {
        throw new Error('This file store cannot make signed links. Download the file through the API instead.');
      }
      throw err;
    }
    if (!data || typeof data.url !== 'string' || !data.url) {
      throw new Error('The API did not return a signed link for this file.');
    }
    return data.url;
  }

  async delete(fileId: string): Promise<boolean> {
    if (!this.http) return false;
    try {
      await this.http.post('/api/storage/delete', { fileId });
      return true;
    } catch {
      return false;
    }
  }
}
export default StorageClient;
