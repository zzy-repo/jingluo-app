// [layer: unit | 依赖: 无（纯模块与 mock fetch/fflate） | 耗时: <3s]
//
// Wave 2 对照测试 2：上行 fflate Gzip 压缩 + 415 明文回退、历史上下文瘦身、ETag 304、模型选择器 TTL 与 CAS 隔离。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wave2-bandwidth-compression.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gunzipSync } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const compress = await loadTsModule('src/services/net/compress.ts')
const netPort = await loadTsModule('src/services/net/port.ts')
const webNet = await loadTsModule('src/services/net/web.ts')
const etagCache = await loadTsModule('src/services/net/etagCache.ts')
const announcements = await loadTsModule('src/features/announcements/index.ts')
const requestBody = await loadTsModule('src/services/chat/pure/requestBody.ts')
const modelPickerCache = await loadTsModule('apps/mobile/src/presentation/chat/modelPickerCache.ts')
const responsesImages = await loadTsModule('apps/mobile/src/shell/adapters/responsesImages.ts')
const responsesImagePicker = await loadTsModule('apps/mobile/src/shell/adapters/responsesImagePicker.ts')

test('fflate 上行压缩对内置大请求启用 gzip 并可在 415 时自动明文降级重试', async () => {
  compress.resetCompressionCache()
  const largePayload = JSON.stringify({ prompt: '重复上下文-'.repeat(400) })
  assert.ok(Buffer.byteLength(largePayload, 'utf8') >= compress.UPLINK_GZIP_MIN_BYTES)

  const seenCalls = []
  const net = webNet.createWebNetworkPort({
    async fetch(_url, init) {
      const headers = init.headers ?? {}
      const encoding = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-encoding')?.[1]
      seenCalls.push({
        encoding,
        isBinary: init.body instanceof Uint8Array,
        body: init.body,
      })
      if (seenCalls.length === 1) {
        return new Response('unsupported media type', { status: 415 })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const res1 = await net.fetchJson({
    url: 'https://api.nekoai.com.cn/v1/chat/compress-test',
    method: 'POST',
    providerKind: 'ours',
    compressBody: true,
    body: largePayload,
  })
  assert.equal(res1.data.ok, true)
  // 第 1 次应发 gzip 二进制，解压还原完整 JSON；遇到 415 后第 2 次降级明文重发
  assert.equal(seenCalls.length, 2)
  assert.equal(seenCalls[0].encoding, 'gzip')
  assert.equal(seenCalls[0].isBinary, true)
  const gunzipped = new TextDecoder().decode(gunzipSync(seenCalls[0].body))
  assert.equal(gunzipped, largePayload)
  assert.equal(seenCalls[1].encoding, undefined)
  assert.equal(seenCalls[1].body, largePayload)

  // 同端点再次请求应记住不支持 gzip，直接明文发出（1 次请求，不再试错 415）
  const res2 = await net.fetchJson({
    url: 'https://api.nekoai.com.cn/v1/chat/compress-test',
    method: 'POST',
    providerKind: 'ours',
    compressBody: true,
    body: largePayload,
  })
  assert.equal(res2.data.ok, true)
  assert.equal(seenCalls.length, 3)
  assert.equal(seenCalls[2].encoding, undefined)

  // 负向对照：第三方 BYOK 渠道即使体大且传了 compressBody 也不走私有/压缩猜测以外行为；未开启时不压
  const thirdParty = compress.prepareCompressedRequest(
    {
      url: 'https://api.openai.com/v1/responses',
      method: 'POST',
      providerKind: 'openai',
      body: largePayload,
    },
    false,
  )
  assert.equal(thirdParty.compressed, false)
  compress.resetCompressionCache()
})

test('slimHistoryMessages 剥离历史 thinking 与搜索冗余字段且不修改本地原对象', () => {
  const original = [
    { role: 'user', content: '第一问' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '一万字历史思考'.repeat(20) },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'tool-1',
          content: [
            {
              type: 'web_search_result',
              title: '结果',
              url: 'https://example.com',
              encrypted_content: 'HUGE_ENCRYPTED_BLOB',
              site_icon: 'data:image/png;base64,AAA',
              image_url: 'https://img.example.com/a.png',
            },
          ],
        },
        {
          type: 'text',
          text: '历史正文',
          citations: [
            { type: 'url_citation', url: 'https://example.com', title: '结果', encrypted_index: 'idx', cited_text: '长引文' },
          ],
        },
      ],
    },
    { role: 'user', content: '第二问' },
  ]

  const slimmed = requestBody.slimHistoryMessages(original)
  const histAssistant = slimmed[1].content
  assert.equal(histAssistant.some((b) => b.type === 'thinking'), false)
  const searchItem = histAssistant[0].content[0]
  assert.equal(searchItem.title, '结果')
  assert.equal(searchItem.url, 'https://example.com')
  assert.equal('encrypted_content' in searchItem, false)
  assert.equal('site_icon' in searchItem, false)
  assert.equal('image_url' in searchItem, false)
  assert.equal('encrypted_index' in histAssistant[1].citations[0], false)
  // 原对象完整保留（本地数据库不丢思考与引用详情）
  assert.equal(original[1].content[0].type, 'thinking')
  assert.equal(original[1].content[1].content[0].encrypted_content, 'HUGE_ENCRYPTED_BLOB')
})

test('fetchWithEtagCache 与公告端口在 304 Not Modified 时零消息体复用缓存', async () => {
  const cache = etagCache.createEtagCache()
  const requests = []
  let callIndex = 0
  const network = {
    async fetchJson(req) {
      requests.push(req)
      callIndex += 1
      if (callIndex === 1) {
        return {
          status: 200,
          headers: { etag: '"ann-v1"' },
          data: {
            announcements: [
              { id: 'a1', title: '维护通知', body: '已修复', createdAt: 1000 },
            ],
          },
        }
      }
      throw new netPort.NetworkError('http-status', 'Not Modified', {
        status: 304,
        headers: { etag: '"ann-v1"' },
      })
    },
  }

  const port = announcements.createEtagAnnouncementPort({
    network,
    url: 'https://api.nekoai.com.cn/api/v1/announcements',
    scope: 'user-1',
    cache,
  })
  const first = await port.list()
  assert.equal(first.length, 1)
  assert.equal(requests[0].headers['If-None-Match'], undefined)

  const second = await port.list()
  assert.equal(second.length, 1)
  assert.equal(second[0].id, 'a1')
  assert.equal(requests[1].headers['If-None-Match'], '"ann-v1"')
})

test('ComposerModelPicker TTL 快照仅在 60s 内同渠道复用，切换渠道或失败后立即刷新', () => {
  const catalogA = {
    sourceId: 'ours',
    protocol: 'openai',
    baseUrl: 'https://a.test/v1',
    channelFingerprint: 'fp-a',
    managed: true,
    status: 'ready',
    models: ['deepseek-v4.1-flash'],
  }
  const catalogB = { ...catalogA, sourceId: 'thirdparty', baseUrl: 'https://b.test/v1', channelFingerprint: 'fp-b', managed: false }
  const fpA = modelPickerCache.catalogChannelFingerprint(catalogA)
  const fpB = modelPickerCache.catalogChannelFingerprint(catalogB)
  const portA = { readCatalog: async () => catalogA }
  const portB = { readCatalog: async () => catalogB }
  const lastSuccess = {
    portIdentity: portA,
    fingerprint: fpA,
    fetchedAtMs: 10_000,
    catalog: catalogA,
  }

  assert.equal(modelPickerCache.shouldReuseCatalogSnapshot({
    lastSuccess,
    portIdentity: portA,
    currentFingerprint: fpA,
    failed: false,
    nowMs: 40_000,
  }), true)
  // 超出 60s TTL 不复用
  assert.equal(modelPickerCache.shouldReuseCatalogSnapshot({
    lastSuccess,
    portIdentity: portA,
    currentFingerprint: fpA,
    failed: false,
    nowMs: 10_000 + modelPickerCache.MODEL_CATALOG_FRESH_TTL_MS,
  }), false)
  // 切换渠道指纹或端口实例不复用
  assert.equal(modelPickerCache.shouldReuseCatalogSnapshot({
    lastSuccess,
    portIdentity: portA,
    currentFingerprint: fpB,
    failed: false,
    nowMs: 20_000,
  }), false)
  assert.equal(modelPickerCache.shouldReuseCatalogSnapshot({
    lastSuccess,
    portIdentity: portB,
    currentFingerprint: fpA,
    failed: false,
    nowMs: 20_000,
  }), false)
  // 上次失败不复用
  assert.equal(modelPickerCache.shouldReuseCatalogSnapshot({
    lastSuccess,
    portIdentity: portA,
    currentFingerprint: fpA,
    failed: true,
    nowMs: 20_000,
  }), false)
})

test('附件 CAS 引用在同一账号作用域内复用，严禁跨账号命中', async () => {
  const cas = responsesImages.createAttachmentCasCache({ maxEntries: 4, ttlMs: 60_000, now: () => 1000 })
  const sha = 'a'.repeat(64)
  responsesImages.registerUploadedAttachmentCas('account:A', {
    sha256: sha,
    mimeType: 'image/webp',
    size: 4096,
    kind: 'image',
    casRef: 'cas://obj/1',
  }, cas)

  const sameUser = await responsesImages.buildAttachmentCasPayload({
    accountScope: 'account:A',
    sha256: sha,
    mimeType: 'image/webp',
    size: 4096,
    kind: 'image',
    bytes: new Uint8Array([1, 2, 3]),
    casCache: cas,
  })
  assert.equal(sameUser.casReused, true)
  assert.equal(sameUser.headers['X-Attachment-Cas-Reuse'], '1')

  // 负向对照：跨账号绝不能命中他人上传的 CAS 文件
  const otherUser = await responsesImages.buildAttachmentCasPayload({
    accountScope: 'account:B',
    sha256: sha,
    mimeType: 'image/webp',
    size: 4096,
    kind: 'image',
    bytes: new Uint8Array([1, 2, 3]),
    casCache: cas,
  })
  assert.equal(otherUser.casReused, false)
  assert.equal(otherUser.headers['X-Attachment-Cas-Reuse'], undefined)
})

test('readPickedResponsesImage 在原图合法但压缩器异常时安全回退原图，不误报 corrupt', async () => {
  // 构造 > 512KB 的合法 JPEG 头尾字节，命中压缩阈值后注入异常的 loadManipulator
  const rawJpeg = new Uint8Array(600 * 1024)
  rawJpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46], 0)
  rawJpeg.set([0xff, 0xd9], rawJpeg.length - 2)

  let removedPath = null
  const prepared = await responsesImagePicker.readPickedResponsesImage(
    {
      name: '2348.jpg',
      uri: 'file:///app/cache/picked-images/photo-test.jpg',
      size: rawJpeg.byteLength,
      mimeType: 'image/jpeg',
    },
    true,
    {
      readUri: async () => rawJpeg,
      removeUri: async (uri) => { removedPath = uri },
      loadManipulator: async () => {
        throw new Error('ImageLoaderNotFoundException')
      },
    },
  )

  assert.equal(prepared.mimeType, 'image/jpeg')
  assert.equal(prepared.bytes.byteLength, rawJpeg.byteLength)
  assert.match(prepared.sha256, /^[a-f0-9]{64}$/)
  assert.equal(removedPath, 'file:///app/cache/picked-images/photo-test.jpg')
})

test('readResponsesImage 启用 CAS 预上传并在后续轮次复用 cas://，失败时安全回落 Base64', async () => {
  const cas = responsesImages.createAttachmentCasCache({ maxEntries: 4, ttlMs: 60_000, now: () => 2000 })
  const rawJpeg = new Uint8Array(24 * 1024)
  rawJpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46], 0)
  rawJpeg.set([0xff, 0xd9], rawJpeg.length - 2)
  const sha = 'b'.repeat(64)
  const attId = `att:${sha}`
  const reader = {
    readMeta: async () => ({ id: attId, name: 'photo.jpg', mimeType: 'image/jpeg', size: rawJpeg.byteLength, sha256: sha }),
    readOriginal: async () => rawJpeg,
  }

  let uploadCalls = 0
  const turn1 = await responsesImages.readResponsesImage(
    reader,
    { id: attId, mimeType: 'image/jpeg' },
    10 * 1024 * 1024,
    {
      accountScope: 'acc:cas',
      reuseCas: true,
      casCache: cas,
      uploadCas: async (input) => {
        uploadCalls += 1
        assert.equal(input.sha256, sha)
        assert.equal(input.bytes.byteLength, rawJpeg.byteLength)
        return `cas://sha256/${sha}`
      },
    },
  )
  assert.equal(uploadCalls, 1)
  assert.equal(turn1.block.image_url, `cas://sha256/${sha}`)
  assert.equal(turn1.size, 0)

  // 第二轮命中 CAS 内存登记表，0 次上传、0 次读盘
  const turn2 = await responsesImages.readResponsesImage(
    { readMeta: reader.readMeta, readOriginal: async () => { throw new Error('should not read original again') } },
    { id: attId, mimeType: 'image/jpeg' },
    10 * 1024 * 1024,
    { accountScope: 'acc:cas', reuseCas: true, casCache: cas, uploadCas: async () => { throw new Error('should not upload again') } },
  )
  assert.equal(turn2.casReused, true)
  assert.equal(turn2.block.image_url, `cas://sha256/${sha}`)

  // 上传失败（网关未开通或网络错误）时必须无感回退内联 Base64，不阻断聊天发送
  const shaFail = 'c'.repeat(64)
  const failFallback = await responsesImages.readResponsesImage(
    {
      readMeta: async () => ({ id: `att:${shaFail}`, name: 'fallback.jpg', mimeType: 'image/jpeg', size: rawJpeg.byteLength, sha256: shaFail }),
      readOriginal: async () => rawJpeg,
    },
    { id: `att:${shaFail}`, mimeType: 'image/jpeg' },
    10 * 1024 * 1024,
    {
      accountScope: 'acc:cas',
      reuseCas: true,
      casCache: cas,
      uploadCas: async () => null,
    },
  )
  assert.ok(failFallback.block.image_url.startsWith('data:image/jpeg;base64,'))
  assert.equal(failFallback.size, rawJpeg.byteLength)
})

test('readPickedResponsesImage 对 AVIF/BMP（含 .jpg 改后缀）支持端侧转码，不可转码时报 unsupported-format 而非 corrupt', async () => {
  const avif = new Uint8Array([0, 0, 0, 20, ...Buffer.from('ftypavif'), 0, 0, 0, 0, ...Buffer.from('mif1')])
  const bmp = new Uint8Array(32)
  bmp[0] = 0x42
  bmp[1] = 0x4d
  const fakeJpegOut = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9])

  const transcoded = await responsesImagePicker.readPickedResponsesImage(
    { name: '2348.jpg', uri: 'file:///app/cache/picked-images/photo-test.avif', size: avif.byteLength, mimeType: 'image/*' },
    true,
    {
      readUri: async (uri) => (uri.endsWith('.avif') ? avif : fakeJpegOut),
      removeUri: async () => undefined,
      loadManipulator: async () => ({
        SaveFormat: { WEBP: 'webp', JPEG: 'jpeg' },
        ImageManipulator: {
          manipulate: () => ({
            renderAsync: async () => ({
              width: 320,
              height: 240,
              saveAsync: async () => ({ uri: 'file:///app/cache/out.jpg' }),
              release() {},
            }),
            release() {},
          }),
        },
      }),
    },
  )
  assert.equal(transcoded.mimeType, 'image/jpeg')
  assert.deepEqual(transcoded.bytes, fakeJpegOut)

  await assert.rejects(
    responsesImagePicker.readPickedResponsesImage(
      { name: '2348.jpg', uri: '', file: new Blob([avif]), size: avif.byteLength, mimeType: 'image/*' },
      true,
    ),
    { reason: 'unsupported-format' },
  )
  await assert.rejects(
    responsesImagePicker.readPickedResponsesImage(
      { name: 'avatar.bmp', uri: '', file: new Blob([bmp]), size: bmp.byteLength, mimeType: 'image/bmp' },
      true,
    ),
    { reason: 'unsupported-format' },
  )
})

test('文件入口选中实际为 WebP 的 .jpg 图时按魔数识别真实格式，不误报 corrupt', async () => {
  const { isImagePickedFile } = await loadTsModule('apps/mobile/src/presentation/chat/attachmentImagePipeline.ts')
  assert.equal(isImagePickedFile({ name: 'pic.avif', mimeType: 'application/octet-stream' }), true)
  assert.equal(isImagePickedFile({ name: 'pic.bmp', mimeType: 'application/octet-stream' }), true)
  assert.equal(isImagePickedFile({ name: 'doc.pdf', mimeType: 'application/pdf' }), false)

  const webp = new Uint8Array(24)
  webp.set(Buffer.from('RIFF'), 0)
  webp.set(Buffer.from('WEBPVP8 '), 8)
  // DocumentPicker 对 .jpg 会给出 extension-guessed MIME；归一化为 image/* 后由魔数识别为 image/webp
  const prepared = await responsesImagePicker.readPickedResponsesImage(
    { name: '2348.jpg', uri: '', file: new Blob([webp]), size: webp.byteLength, mimeType: 'image/*' },
    true,
  )
  assert.equal(prepared.mimeType, 'image/webp')
})

test('readPickedResponsesImage 对缺少尾标 0xFFD9 的 JPEG 在解码器可解码时重编码放行，真截断仍报 corrupt', async () => {
  const noEoiJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const rescuedJpegOut = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9])

  const rescued = await responsesImagePicker.readPickedResponsesImage(
    { name: '2348.jpg', uri: 'file:///app/cache/picked-images/2348.jpg', size: noEoiJpeg.byteLength, mimeType: 'image/jpeg' },
    true,
    {
      readUri: async (uri) => (uri.endsWith('2348.jpg') ? noEoiJpeg : rescuedJpegOut),
      removeUri: async () => undefined,
      loadManipulator: async () => ({
        SaveFormat: { WEBP: 'webp', JPEG: 'jpeg' },
        ImageManipulator: {
          manipulate: () => ({
            renderAsync: async () => ({
              width: 800,
              height: 600,
              saveAsync: async () => ({ uri: 'file:///app/cache/rescued.jpg' }),
              release() {},
            }),
            release() {},
          }),
        },
      }),
    },
  )
  assert.equal(rescued.mimeType, 'image/jpeg')
  assert.deepEqual(rescued.bytes, rescuedJpegOut)

  await assert.rejects(
    responsesImagePicker.readPickedResponsesImage(
      { name: 'broken.jpg', uri: 'file:///app/cache/picked-images/broken.jpg', size: noEoiJpeg.byteLength, mimeType: 'image/jpeg' },
      true,
      {
        readUri: async () => noEoiJpeg,
        removeUri: async () => undefined,
        loadManipulator: async () => {
          throw new Error('decode failed')
        },
      },
    ),
    { reason: 'corrupt' },
  )
})
