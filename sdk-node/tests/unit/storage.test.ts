import { StorageClient } from '../../src/storage';

describe('StorageClient', () => {
  let storageClient: StorageClient;
  let mockHttp: any;

  beforeEach(() => {
    mockHttp = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(),
      defaults: { baseURL: 'http://localhost:3000' },
    };
    storageClient = new StorageClient(mockHttp);
    jest.clearAllMocks();
  });

  describe('configure', () => {
    it('should set project context', () => {
      expect(() => storageClient.configure('my-project')).not.toThrow();
    });
  });

  describe('upload', () => {
    it('should throw when not configured', async () => {
      const noBaseHttp = { ...mockHttp, defaults: { baseURL: '' } };
      const unconfigured = new StorageClient(noBaseHttp);
      // StorageClient always has http set from constructor, but projectName is undefined
      await expect(unconfigured.upload(Buffer.from('test'), {
        filename: 'test.txt',
        contentType: 'text/plain',
        category: 'documents',
      })).rejects.toThrow('SDK Storage not initialized');
    });

    it('should perform 3-step upload with buffer', async () => {
      storageClient.configure('my-project');

      mockHttp.post
        .mockResolvedValueOnce({ data: { url: '/api/storage/upload-raw/file-1', fileId: 'file-1' } })
        .mockResolvedValueOnce({ data: { success: true } });
      mockHttp.put.mockResolvedValueOnce({ status: 200 });

      const result = await storageClient.upload(Buffer.from('file content'), {
        filename: 'test.txt',
        contentType: 'text/plain',
        category: 'documents',
      });

      expect(mockHttp.post).toHaveBeenCalledTimes(2);
      expect(mockHttp.put).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ success: true });
    });

    it('should return null on upload error', async () => {
      storageClient.configure('my-project');
      mockHttp.post.mockRejectedValue(new Error('Upload failed'));

      const result = await storageClient.upload(Buffer.from('test'), {
        filename: 'test.txt',
        contentType: 'text/plain',
        category: 'docs',
      });

      expect(result).toBeNull();
    });
  });

  describe('signedUrl', () => {
    it('asks the API for a presigned link and returns it', async () => {
      mockHttp.get.mockResolvedValue({ data: { url: 'https://objects.example.com/b/k?X-Amz-Signature=x', expiresIn: 3600 } });
      const url = await storageClient.signedUrl('file-123', { expiresIn: 3600 });
      expect(url).toBe('https://objects.example.com/b/k?X-Amz-Signature=x');
      expect(mockHttp.get).toHaveBeenCalledWith('/api/storage/file/file-123', { params: { presigned: 1, expiresIn: 3600 } });
    });

    it('omits expiresIn when not given', async () => {
      mockHttp.get.mockResolvedValue({ data: { url: 'https://s/x' } });
      await storageClient.signedUrl('file-1');
      expect(mockHttp.get).toHaveBeenCalledWith('/api/storage/file/file-1', { params: { presigned: 1 } });
    });

    it('throws a clear error when the store cannot sign links', async () => {
      mockHttp.get.mockRejectedValue(Object.assign(new Error('Request failed with status code 501'), {
        response: { status: 501, data: { code: 'presign_unsupported' } },
      }));
      await expect(storageClient.signedUrl('file-1')).rejects.toThrow('cannot make signed links');
    });

    it('throws when the API answers without a url', async () => {
      mockHttp.get.mockResolvedValue({ data: {} });
      await expect(storageClient.signedUrl('file-1')).rejects.toThrow('did not return a signed link');
    });
  });

  describe('delete', () => {
    it('should delete file successfully', async () => {
      mockHttp.post.mockResolvedValue({});

      const result = await storageClient.delete('file-123');
      expect(result).toBe(true);
      expect(mockHttp.post).toHaveBeenCalledWith('/api/storage/delete', { fileId: 'file-123' });
    });

    it('should return false on error', async () => {
      mockHttp.post.mockRejectedValue(new Error('Delete failed'));

      const result = await storageClient.delete('file-123');
      expect(result).toBe(false);
    });
  });
});
