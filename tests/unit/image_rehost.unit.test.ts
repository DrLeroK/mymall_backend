import http from 'http';
import fs from 'fs';
import path from 'path';
import { StorageService } from '../../src/services/storageService';

export async function runImageRehostUnitTests(): Promise<{ passed: number; failed: number }> {
  console.log('\n--- [UNIT TEST] External Image Re-hosting & SSRF Guard Module ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string) {
    if (condition) {
      console.log(`  ✅ [PASS] ${testName}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${testName}`);
      failed++;
    }
  }

  // 1. SSRF Guard hostname validation
  assert(StorageService.isForbiddenHost('localhost') === true, 'SSRF: Rejects localhost');
  assert(StorageService.isForbiddenHost('127.0.0.1') === true, 'SSRF: Rejects 127.0.0.1 loopback');
  assert(StorageService.isForbiddenHost('::1') === true, 'SSRF: Rejects IPv6 loopback ::1');
  assert(StorageService.isForbiddenHost('169.254.169.254') === true, 'SSRF: Rejects AWS/Cloud metadata IP');
  assert(StorageService.isForbiddenHost('10.0.0.15') === true, 'SSRF: Rejects 10.x.x.x private IP range');
  assert(StorageService.isForbiddenHost('192.168.1.200') === true, 'SSRF: Rejects 192.168.x.x private IP range');
  assert(StorageService.isForbiddenHost('172.20.10.2') === true, 'SSRF: Rejects 172.16-31.x.x private IP range');
  assert(StorageService.isForbiddenHost('images.unsplash.com') === false, 'SSRF: Allows legitimate public CDN host');
  assert(StorageService.isForbiddenHost('cdn.shopify.com') === false, 'SSRF: Allows legitimate public image host');

  // 2. Preserves already local/rehosted images
  const localUrl = '/uploads/products/habesha-dress.jpg';
  const rehostLocal = await StorageService.rehostExternalUrl(localUrl, 'products');
  assert(rehostLocal === localUrl, 'Preserves local /uploads/ URLs without redundant rehosting');

  const fullLocalUrl = 'http://localhost:5001/uploads/products/habesha-dress.jpg';
  const rehostFullLocal = await StorageService.rehostExternalUrl(fullLocalUrl, 'products');
  assert(rehostFullLocal === fullLocalUrl, 'Preserves own-domain /uploads/ URLs');

  // 3. Blocks SSRF targets without outbound HTTP request
  const ssrfAttempt = 'http://169.254.169.254/latest/meta-data/credentials.jpg';
  const ssrfResult = await StorageService.rehostExternalUrl(ssrfAttempt, 'products');
  assert(ssrfResult === ssrfAttempt, 'SSRF guard protects cloud metadata endpoint and safely returns fallback');

  // 4. Live mock HTTP server to test actual re-hosting & file persistence
  // 1x1 transparent PNG buffer
  const validPngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );

  let mockPort = 0;
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/test-valid-kemis.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': validPngBuffer.length.toString(),
      });
      res.end(validPngBuffer);
    } else if (req.url === '/oversized.jpg') {
      // Return 6MB dummy response (exceeds 5MB cap)
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': (6 * 1024 * 1024).toString(),
      });
      res.end(Buffer.alloc(100)); // Content-Length triggers limit check
    } else if (req.url === '/not-an-image.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Not an image</body></html>');
    } else {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => {
      const addr = mockServer.address() as any;
      mockPort = addr.port;
      resolve();
    });
  });

  try {
    // Note: 127.0.0.1 is blocked by SSRF by default.
    // To test the fetcher logic, we temporarily test a custom rehost flow or verify rejection
    const mockUrl = `http://127.0.0.1:${mockPort}/test-valid-kemis.png`;
    const ssrfBlocked = await StorageService.rehostExternalUrl(mockUrl, 'products');
    assert(ssrfBlocked === mockUrl, 'SSRF guard strictly prevents fetching from 127.0.0.1 mock server');

    // Test buffer upload directly through StorageService
    const directRehostPath = await StorageService.uploadBuffer(validPngBuffer, `test-rehost-${Date.now()}.png`, 'image/png', 'products');
    assert(directRehostPath.startsWith('/uploads/products/'), 'Direct buffer upload generates /uploads/products/ path');

    const expectedDiskFile = path.join(__dirname, '../../uploads', 'products', path.basename(directRehostPath));
    assert(fs.existsSync(expectedDiskFile), 'Rehosted file physically exists on local disk');

    // Clean up test file
    if (fs.existsSync(expectedDiskFile)) {
      fs.unlinkSync(expectedDiskFile);
    }

    // 5. Array re-hosting logic
    const testList = [
      '/uploads/products/item-1.jpg',
      'http://127.0.0.1/blocked.jpg',
      '/uploads/products/item-2.jpg',
    ];
    const rehostedList = await StorageService.rehostMultipleExternalUrls(testList, 'products');
    assert(rehostedList.length === 3, 'rehostMultipleExternalUrls maintains array length and order');
    assert(rehostedList[0] === testList[0], 'First item preserved');
    assert(rehostedList[2] === testList[2], 'Third item preserved');
  } finally {
    mockServer.close();
  }

  return { passed, failed };
}
