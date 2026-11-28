import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

export class StorageService {
  private static s3Client: S3Client | null = null;

  /**
   * Determine if Cloudflare R2 is configured and active
   */
  public static isR2Configured(): boolean {
    return Boolean(
      process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET_NAME
    );
  }

  /**
   * Lazily initialize and return the S3 client for Cloudflare R2
   */
  private static getS3Client(): S3Client {
    if (!this.s3Client) {
      const accountId = process.env.R2_ACCOUNT_ID;
      const accessKeyId = process.env.R2_ACCESS_KEY_ID!;
      const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY!;

      this.s3Client = new S3Client({
        region: 'auto',
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId,
          secretAccessKey,
        },
      });
    }
    return this.s3Client;
  }

  /**
   * Upload an uploaded file to storage (Cloudflare R2 if configured, otherwise local disk)
   *
   * @param file Express.Multer.File object (with either .path or .buffer)
   * @param folder Target folder category ('products' | 'branding' | 'screenshots' | 'general')
   * @returns Public URL of the uploaded image
   */
  public static async uploadFile(
    file: Express.Multer.File,
    folder: 'products' | 'branding' | 'screenshots' | 'general' = 'general'
  ): Promise<string> {
    if (!file) throw new Error('No file provided for upload.');

    const ext = path.extname(file.originalname) || '.jpg';
    const uniqueName = `${folder}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

    // --- OPTION A: Cloudflare R2 (S3 API) ---
    if (this.isR2Configured()) {
      try {
        const client = this.getS3Client();
        const bucket = process.env.R2_BUCKET_NAME!;
        const key = `${folder}/${uniqueName}`;

        let fileBuffer: Buffer;
        if (file.buffer) {
          fileBuffer = file.buffer;
        } else if (file.path && fs.existsSync(file.path)) {
          fileBuffer = fs.readFileSync(file.path);
        } else {
          throw new Error('File buffer or path not found on upload object.');
        }

        const mimeType = file.mimetype || 'image/jpeg';

        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: fileBuffer,
            ContentType: mimeType,
          })
        );

        // Clean up temporary local disk file if it was saved by multer
        if (file.path && fs.existsSync(file.path)) {
          try {
            fs.unlinkSync(file.path);
          } catch {}
        }

        // Generate public URL
        const publicDomain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/+$/, '');
        if (publicDomain) {
          return `${publicDomain}/${key}`;
        }
        return `https://${bucket}.r2.dev/${key}`;
      } catch (err: any) {
        console.warn(`[StorageService] Cloudflare R2 upload failed, falling back to local storage: ${err.message}`);
      }
    }

    // --- OPTION B: Local Disk Fallback (Zero-Config / Offline / Dev) ---
    const targetDir = path.join(__dirname, '../../uploads', folder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    if (file.path && fs.existsSync(file.path)) {
      const filename = path.basename(file.path);
      const actualFolder = path.basename(path.dirname(file.path));
      if (actualFolder !== folder) {
        const destPath = path.join(targetDir, filename);
        fs.renameSync(file.path, destPath);
      }
      return `/uploads/${folder}/${filename}`;
    } else if (file.buffer) {
      const targetPath = path.join(targetDir, uniqueName);
      fs.writeFileSync(targetPath, file.buffer);
      return `/uploads/${folder}/${uniqueName}`;
    }

    throw new Error('Unable to store uploaded file.');
  }

  /**
   * Upload multiple files in parallel
   */
  public static async uploadMultipleFiles(
    files: Express.Multer.File[],
    folder: 'products' | 'branding' | 'screenshots' | 'receipts' | 'general' = 'products'
  ): Promise<string[]> {
    if (!files || files.length === 0) return [];
    return Promise.all(files.map((f) => this.uploadFile(f, folder as any)));
  }

  /**
   * Upload a memory buffer (e.g. generated digital receipt) to storage
   */
  public static async uploadBuffer(
    buffer: Buffer,
    filename: string,
    mimeType: string,
    folder: 'products' | 'branding' | 'screenshots' | 'receipts' | 'general' = 'receipts'
  ): Promise<string> {
    if (!buffer) throw new Error('No buffer provided for upload.');

    const uniqueName = filename || `${folder}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.html`;

    // --- OPTION A: Cloudflare R2 (S3 API) ---
    if (this.isR2Configured()) {
      try {
        const client = this.getS3Client();
        const bucket = process.env.R2_BUCKET_NAME!;
        const key = `${folder}/${uniqueName}`;

        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: buffer,
            ContentType: mimeType,
          })
        );

        const publicDomain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/+$/, '');
        if (publicDomain) {
          return `${publicDomain}/${key}`;
        }
        return `https://${bucket}.r2.dev/${key}`;
      } catch (err: any) {
        console.warn(`[StorageService] Cloudflare R2 uploadBuffer failed, falling back to local storage: ${err.message}`);
      }
    }

    // --- OPTION B: Local Disk Fallback ---
    const uploadsDir = path.join(__dirname, '../../uploads', folder);
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
    const targetPath = path.join(uploadsDir, uniqueName);
    fs.writeFileSync(targetPath, buffer);
    return `/uploads/${folder}/${uniqueName}`;
  }

  /**
   * SSRF Protection helper: verifies whether a hostname is a dangerous local, loopback, or private network address
   */
  public static isForbiddenHost(hostname: string): boolean {
    if (!hostname) return true;
    const lower = hostname.toLowerCase().trim();

    // Loopback & local
    if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '0.0.0.0' || lower === '[::1]') {
      return true;
    }

    // Common cloud metadata and internal domains
    if (
      lower === '169.254.169.254' ||
      lower.endsWith('.internal') ||
      lower.endsWith('.local') ||
      lower.endsWith('.localhost')
    ) {
      return true;
    }

    // IPv4 Private subnets: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16
    if (
      /^10\./.test(lower) ||
      /^192\.168\./.test(lower) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(lower) ||
      /^169\.254\./.test(lower)
    ) {
      return true;
    }

    return false;
  }

  /**
   * Download and securely re-host an external image link to local storage or Cloudflare R2
   * Protects against broken external links, content tampering, and mixed-content issues.
   *
   * @param url External image link (e.g. https://images.unsplash.com/...)
   * @param folder Destination folder ('products' | 'branding' | 'screenshots' | 'general')
   * @returns Permanent internal URL (e.g. /uploads/products/products-1718000000-abcd.jpg)
   */
  public static async rehostExternalUrl(
    url: string,
    folder: 'products' | 'branding' | 'screenshots' | 'general' = 'products'
  ): Promise<string> {
    if (!url || typeof url !== 'string') return url;
    const trimmed = url.trim();

    // If it's already an internal /uploads/ URL, data URL, or not HTTP(S), keep as-is
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
      return trimmed;
    }

    // If it's already hosted on our own R2 bucket or local uploads path, do not duplicate
    if (trimmed.includes('/uploads/')) {
      return trimmed;
    }
    const r2PublicDomain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/+$/, '');
    if (r2PublicDomain && trimmed.startsWith(r2PublicDomain)) {
      return trimmed;
    }

    try {
      const parsed = new URL(trimmed);

      // Only allow http: or https:
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return trimmed;
      }

      // Enforce SSRF protection
      if (this.isForbiddenHost(parsed.hostname)) {
        console.warn(`[StorageService] SSRF guard blocked forbidden external host: ${parsed.hostname}`);
        return trimmed;
      }

      // Fetch external image with 8-second timeout
      const response = await fetch(trimmed, {
        signal: AbortSignal.timeout(8000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; MyMall-Media-Proxy/1.0)',
          Accept: 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/*;q=0.8',
        },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      // Validate Content-Type
      const rawContentType = response.headers.get('content-type') || '';
      const contentType = rawContentType.toLowerCase().split(';')[0].trim();

      const validMimes: Record<string, string> = {
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'image/avif': '.avif',
        'image/svg+xml': '.svg',
      };

      const ext = validMimes[contentType];
      if (!ext) {
        throw new Error(`Unsupported or non-image Content-Type: ${contentType || 'unknown'}`);
      }

      // Validate Content-Length if present (max 5MB)
      const MAX_SIZE = 5 * 1024 * 1024;
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader && parseInt(contentLengthHeader, 10) > MAX_SIZE) {
        throw new Error(`Image size exceeds 5MB limit (${contentLengthHeader} bytes)`);
      }

      // Read buffer and check total byte length
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length > MAX_SIZE) {
        throw new Error(`Image payload exceeds 5MB limit (${buffer.length} bytes)`);
      }

      const uniqueName = `${folder}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      const rehostedUrl = await this.uploadBuffer(buffer, uniqueName, contentType, folder);

      return rehostedUrl;
    } catch (err: any) {
      console.warn(`[StorageService] Could not re-host external image (${trimmed}): ${err.message}. Retaining original link.`);
      return trimmed;
    }
  }

  /**
   * Re-host an array of image URLs in parallel (e.g. for multi-image product catalogs)
   */
  public static async rehostMultipleExternalUrls(
    urls: string[],
    folder: 'products' | 'branding' | 'screenshots' | 'general' = 'products'
  ): Promise<string[]> {
    if (!urls || !Array.isArray(urls)) return [];
    return Promise.all(urls.map((u) => this.rehostExternalUrl(u, folder)));
  }
}

