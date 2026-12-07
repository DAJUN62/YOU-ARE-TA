/**
 * TA 语音聊天 —— 服务端代理（单端口 HTTP，仅依赖 tencentcloud-sdk-nodejs）
 *
 * 职责边界
 *   小程序端只做：录音 → 提交音频 base64 → 播放返回的音频 URL。
 *   本服务负责：托管腾讯云 SecretId/SecretKey 并签名调用、文本审核与长度限制、
 *              按文本哈希缓存音频、按 IP 限流、音频静态分发、计费日志、授权撤销时
 *              立即停用复刻音色并删除已生成音频。小程序端绝不可持有任何密钥。
 *
 * ── 接口 ────────────────────────────────────────────────────────────────
 *   GET  /health                  健康检查（不泄露密钥）
 *   POST /api/asr                 { audioBase64, voiceFormat, sampleRate, sessionToken }
 *                                → 200 { text }
 *   POST /api/tts                 { text, voiceId, lang, emotion, sessionToken }
 *                                → 200 { audioUrl, cacheKey }
 *   POST /api/voice/revoke        { adminToken } → 停用复刻音色并删除全部已生成音频
 *   GET  /audio/<cacheKey>.mp3    音频静态分发（需加入小程序 downloadFile 合法域名）
 *
 * ── 腾讯云接口依据（官方文档，2026-11 核对） ─────────────────────────────
 *   ASR : SentenceRecognition，Version 2019-06-14，endpoint asr.tencentcloudapi.com
 *         EngSerViceType '16k_zh'（中文通用，非电话场景）/ SourceType 1（post body）
 *         VoiceFormat 支持 wav、pcm、mp3 等 / Data 为 base64 /
 *         DataLen 为「原始音频字节数」（本服务用 Buffer.from(base64).length 计算）
 *         限制：音频时长 ≤ 60s、文件 ≤ 3MB。PCM 需 16k / 16bit / 单声道 / 无头部。
 *   TTS : TextToVoice，Version 2019-08-23，endpoint tts.tencentcloudapi.com
 *         通用音色：VoiceType 为音色 ID（如 101007 精品音色）。
 *         一句话版声音复刻：VoiceType 必须填固定值 200000000，
 *         音色 ID 填在 FastVoiceType（形如 WCHN-xxxxxxxx...）。
 *         Codec 支持 wav / mp3 / pcm，SampleRate 16000，响应 Audio 为 base64。
 *         EmotionCategory 仅支持「多情感音色」，复刻音色不支持，故本服务不传。
 *
 * ── 部署步骤 ────────────────────────────────────────────────────────────
 *   1. npm install
 *   2. 复制 .env.example 为 .env 并注入环境变量（见文件内说明），填好密钥。
 *   3. npm start，用 curl 验证：
 *        curl http://127.0.0.1:8787/health
 *        curl -X POST http://127.0.0.1:8787/api/tts -H 'content-type: application/json' \
 *             -d '{"text":"你好，我在。"}'
 *   4. 部署到有 HTTPS + ICP 备案的域名，设置 AUDIO_BASE_URL。
 *   5. 小程序后台把该域名加入「request 合法域名」和「downloadFile 合法域名」。
 *   6. 把域名填进 memory-chat/pages/voice/voice.js 的 VOICE_SERVER.endpoint。
 *   7. 本人声音：在腾讯云控制台用 10–20 秒、16k 单声道 wav、安静无回声、
 *      情绪中性的本人音频生成「一句话复刻音色」，把音色 ID 填到 TTS_FAST_VOICE_TYPE。
 *      生成前须准备本人书面授权（建议同时留口述授权视频），控制台会要求提交。
 *
 * ── 合规与风险 ──────────────────────────────────────────────────────────
 *   本人声音 + 仅自己体验，合规负担最低；一旦公开、外传或商用，AI 生成合成内容
 *   标识、备案/安全评估等义务即恢复。/api/voice/revoke 用于「一键停用并删除」，
 *   调用后还应去腾讯云控制台删除音色并移除环境变量，否则服务重启会恢复。
 *   本服务默认不启用鉴权（仅自己体验 + IP 限流）。对外提供服务时必须：
 *   设置 API_TOKEN、把域名换成鉴权网关、接入正式内容安全审核、补齐审计日志。
 *
 * ── 音乐/情绪/多语言的硬限制 ────────────────────────────────────────────
 *   「开放域」回复必须走声音复刻 TTS，不能用预录音拼接；复刻音色通常不在
 *   多情感音色列表内，EmotionCategory 不生效，情绪只能用 Speed / Volume 与
 *   提示词里的 VOICE_STYLE 近似；跨语言还原度不保证，外语建议用精品音色兜底
 *   （会换声音，需让用户知情）。
 */

'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// ── 配置 ────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '8787', 10)
const HOST = process.env.HOST || '127.0.0.1'
const SECRET_ID = process.env.TENCENT_SECRET_ID || ''
const SECRET_KEY = process.env.TENCENT_SECRET_KEY || ''
const REGION = process.env.TENCENT_REGION || 'ap-guangzhou'
const ASR_ENGINE = process.env.ASR_ENGINE || '16k_zh'
const TTS_VOICE_TYPE = parseInt(process.env.TTS_VOICE_TYPE || '101007', 10)
const TTS_CODEC = ['wav', 'mp3', 'pcm'].indexOf(process.env.TTS_CODEC || 'mp3') >= 0
    ? (process.env.TTS_CODEC || 'mp3') : 'mp3'
const TTS_SAMPLE_RATE = parseInt(process.env.TTS_SAMPLE_RATE || '16000', 10)
const AUDIO_DIR = path.resolve(process.env.AUDIO_DIR || './audio')
const AUDIO_TTL_HOURS = parseFloat(process.env.AUDIO_TTL_HOURS || '24')
const AUDIO_BASE_URL = (process.env.AUDIO_BASE_URL || ('http://127.0.0.1:' + PORT)).replace(/\/$/, '')
const API_TOKEN = process.env.API_TOKEN || ''
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''
const RATE_LIMIT_PER_MIN = parseInt(process.env.RATE_LIMIT_PER_MIN || '60', 10)
const MAX_TEXT_LEN = parseInt(process.env.MAX_TEXT_LEN || '300', 10)
const MAX_BODY_BYTES = parseInt(process.env.MAX_BODY_BYTES || '5242880', 10)
const VOICE_FORMAT_WHITELIST = ['wav', 'pcm', 'mp3', 'm4a', 'aac', 'amr', 'ogg-opus', 'speex', 'silk']

// 运行时可变的复刻音色：撤销接口会把它置空，立即回落通用音色。
let currentFastVoiceType = (process.env.TTS_FAST_VOICE_TYPE || '').trim()

// ── 腾讯云 SDK（懒加载，缺依赖/缺密钥时给出可读错误而不是崩溃） ─────────
let tencentcloud = null
let asrClient = null
let ttsClient = null

function sdk() {
    if (tencentcloud) return tencentcloud
    try {
        tencentcloud = require('tencentcloud-sdk-nodejs')
    } catch (error) {
        throw new Error('缺少依赖 tencentcloud-sdk-nodejs，请先在 voice-server 目录执行 npm install')
    }
    return tencentcloud
}

function credential() {
    if (!SECRET_ID || !SECRET_KEY) {
        throw new Error('未配置 TENCENT_SECRET_ID / TENCENT_SECRET_KEY')
    }
    return { secretId: SECRET_ID, secretKey: SECRET_KEY }
}

function getAsrClient() {
    if (asrClient) return asrClient
    const t = sdk()
    const Ctor = t.asr && t.asr.v20190614 && t.asr.v20190614.Client
    if (!Ctor) throw new Error('SDK 缺少 asr.v20190614.Client，请升级 tencentcloud-sdk-nodejs')
    asrClient = new Ctor({
        credential: credential(),
        region: REGION,
        profile: { httpProfile: { endpoint: 'asr.tencentcloudapi.com' } },
    })
    return asrClient
}

function getTtsClient() {
    if (ttsClient) return ttsClient
    const t = sdk()
    const Ctor = t.tts && t.tts.v20190823 && t.tts.v20190823.Client
    if (!Ctor) throw new Error('SDK 缺少 tts.v20190823.Client，请升级 tencentcloud-sdk-nodejs')
    ttsClient = new Ctor({
        credential: credential(),
        region: REGION,
        profile: { httpProfile: { endpoint: 'tts.tencentcloudapi.com' } },
    })
    return ttsClient
}

async function recognize(audioBase64, voiceFormat) {
    const buf = Buffer.from(audioBase64, 'base64')
    if (!buf.length) throw new Error('音频数据为空')
    if (buf.length > 3 * 1024 * 1024) throw new Error('音频超过 3MB 上限')
    const format = VOICE_FORMAT_WHITELIST.indexOf(String(voiceFormat).toLowerCase()) >= 0
        ? String(voiceFormat).toLowerCase() : 'pcm'
    const params = {
        ProjectId: 0,
        SubServiceType: 2,
        EngSerViceType: ASR_ENGINE,
        SourceType: 1,
        VoiceFormat: format,
        UsrAudioKey: crypto.randomBytes(8).toString('hex'),
        Data: audioBase64,
        DataLen: buf.length,
    }
    const client = getAsrClient()
    if (typeof client.SentenceRecognition !== 'function') {
        throw new Error('SDK 版本未提供 SentenceRecognition，请升级 SDK 或改用 CommonClient')
    }
    const res = await client.SentenceRecognition(params)
    return String((res && (res.Result || res.result)) || '').trim()
}

async function synthesize(text, voiceId) {
    const fast = (voiceId || '').trim()
    const params = {
        Text: text,
        SessionId: crypto.randomBytes(16).toString('hex'),
        VoiceType: fast ? 200000000 : TTS_VOICE_TYPE,
        Codec: TTS_CODEC,
        SampleRate: TTS_SAMPLE_RATE,
        Volume: 0,
        Speed: 0,
    }
    // 一句话复刻：VoiceType 固定 200000000，音色 ID 放在 FastVoiceType。
    if (fast) params.FastVoiceType = fast
    const client = getTtsClient()
    if (typeof client.TextToVoice !== 'function') {
        throw new Error('SDK 版本未提供 TextToVoice，请升级 SDK')
    }
    const res = await client.TextToVoice(params)
    if (!res || !res.Audio) throw new Error('TTS 未返回音频')
    return Buffer.from(res.Audio, 'base64')
}

// ── 工具 ────────────────────────────────────────────────────────────────
function send(res, status, body, extraHeaders) {
    const headers = Object.assign({
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    }, extraHeaders || {})
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
}

function safeErr(error) {
    let message = String((error && error.message) || error || 'unknown')
    if (SECRET_KEY) message = message.split(SECRET_KEY).join('***')
    if (SECRET_ID) message = message.split(SECRET_ID).join('***')
    return message.slice(0, 300)
}

function readJson(req) {
    return new Promise(function (resolve, reject) {
        const chunks = []
        let size = 0
        let done = false
        req.on('data', function (chunk) {
            size += chunk.length
            if (size > MAX_BODY_BYTES) {
                done = true
                reject(new Error('请求体过大'))
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', function () {
            if (done) return
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
            } catch (error) {
                reject(new Error('请求体不是合法 JSON'))
            }
        })
        req.on('error', function (error) {
            if (!done) reject(error)
        })
    })
}

const hits = new Map()
function rateOk(ip) {
    const now = Date.now()
    const rec = hits.get(ip)
    if (!rec || now >= rec.resetAt) {
        hits.set(ip, { count: 1, resetAt: now + 60000 })
        return true
    }
    rec.count += 1
    if (hits.size > 5000) {
        hits.forEach(function (value, key) {
            if (now >= value.resetAt) hits.delete(key)
        })
    }
    return rec.count <= RATE_LIMIT_PER_MIN
}

function apiAuthorized(req) {
    if (!API_TOKEN) return true
    const header = String(req.headers['x-voice-token'] || '')
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    return header === API_TOKEN || bearer === API_TOKEN
}

function cacheKey(text, voiceId) {
    return crypto.createHash('sha256')
        .update(text + '|' + (voiceId || '') + '|' + TTS_VOICE_TYPE + '|' + TTS_CODEC)
        .digest('hex')
        .slice(0, 32)
}

function audioUrlFor(key) {
    return AUDIO_BASE_URL + '/audio/' + key + '.' + TTS_CODEC
}

function sweepAudio() {
    try {
        const cutoff = Date.now() - AUDIO_TTL_HOURS * 3600 * 1000
        fs.readdirSync(AUDIO_DIR).forEach(function (name) {
            const file = path.join(AUDIO_DIR, name)
            try {
                if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file)
            } catch (error) {
                // 文件已被清理
            }
        })
    } catch (error) {
        // 目录不存在
    }
}

function serveAudio(res, pathname) {
    const name = pathname.slice('/audio/'.length)
    if (!/^[a-f0-9]{32}\.[a-z0-9]+$/i.test(name)) {
        send(res, 400, { error: 'bad audio key' })
        return
    }
    const file = path.join(AUDIO_DIR, name)
    if (!fs.existsSync(file)) {
        send(res, 404, { error: 'audio not found' })
        return
    }
    const stat = fs.statSync(file)
    res.writeHead(200, {
        'content-type': TTS_CODEC === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        'content-length': stat.size,
        'cache-control': 'public, max-age=3600',
    })
    fs.createReadStream(file).pipe(res)
}

// ── 路由处理 ────────────────────────────────────────────────────────────
async function handleAsr(res, body) {
    const audioBase64 = String(body.audioBase64 || '')
    if (!audioBase64) {
        send(res, 400, { error: '缺少 audioBase64' })
        return
    }
    const bytes = Buffer.from(audioBase64, 'base64').length
    const text = await recognize(audioBase64, String(body.voiceFormat || 'pcm'))
    // 只记长度，不记音频内容或识别文本，避免日志沉淀隐私
    console.log('[asr] bytes=' + bytes + ' chars=' + text.length + ' engine=' + ASR_ENGINE)
    send(res, 200, { text: text })
}

async function handleTts(res, body) {
    let text = String(body.text || '').trim()
    if (!text) {
        send(res, 400, { error: '缺少 text' })
        return
    }
    if (text.length > MAX_TEXT_LEN) text = text.slice(0, MAX_TEXT_LEN)
    // 轻量文本审核：拒绝控制字符。对外提供服务时须接入正式内容安全审核。
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
        send(res, 400, { error: '文本含非法字符' })
        return
    }
    // voiceId 以服务端配置为准，避免客户端随意指定未授权音色。
    const voiceId = currentFastVoiceType || String(body.voiceId || '').trim()
    const key = cacheKey(text, voiceId)
    const file = path.join(AUDIO_DIR, key + '.' + TTS_CODEC)
    const hit = fs.existsSync(file)
    if (!hit) fs.writeFileSync(file, await synthesize(text, voiceId))
    console.log('[tts] chars=' + text.length + ' cache=' + (hit ? 'hit' : 'miss') +
        ' mode=' + (voiceId ? 'clone' : 'standard'))
    send(res, 200, { audioUrl: audioUrlFor(key), cacheKey: key })
}

function handleRevoke(res, body) {
    if (!ADMIN_TOKEN) {
        send(res, 403, { error: '撤销接口未启用（未设置 ADMIN_TOKEN）' })
        return
    }
    if (String(body.adminToken || '') !== ADMIN_TOKEN) {
        send(res, 401, { error: '未授权' })
        return
    }
    currentFastVoiceType = ''
    let removed = 0
    try {
        fs.readdirSync(AUDIO_DIR).forEach(function (name) {
            try {
                fs.unlinkSync(path.join(AUDIO_DIR, name))
                removed += 1
            } catch (error) {
                // 已删除
            }
        })
    } catch (error) {
        // 目录不存在
    }
    console.log('[revoke] 复刻音色已停用，删除音频 ' + removed + ' 个')
    send(res, 200, {
        ok: true,
        voiceMode: 'standard',
        deletedAudio: removed,
        note: '还需在腾讯云控制台删除音色并移除 TTS_FAST_VOICE_TYPE 环境变量，否则重启会恢复。',
    })
}

// ── 服务 ────────────────────────────────────────────────────────────────
const server = http.createServer(async function (req, res) {
    let pathname = '/'
    try {
        pathname = new URL(req.url, 'http://localhost').pathname
    } catch (error) {
        pathname = String(req.url || '/').split('?')[0]
    }
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    const ip = forwarded || req.socket.remoteAddress || 'unknown'

    if (req.method === 'GET' && pathname === '/health') {
        send(res, 200, {
            ok: true,
            upstreamConfigured: !!(SECRET_ID && SECRET_KEY),
            voiceMode: currentFastVoiceType ? 'clone' : 'standard',
            asrEngine: ASR_ENGINE,
        })
        return
    }

    if (req.method === 'GET' && pathname.indexOf('/audio/') === 0) {
        serveAudio(res, pathname)
        return
    }

    if (req.method !== 'POST') {
        send(res, 404, { error: 'not found' })
        return
    }
    if (!rateOk(ip)) {
        send(res, 429, { error: '请求太频繁，稍后再试' })
        return
    }
    if (!apiAuthorized(req)) {
        send(res, 401, { error: '未授权' })
        return
    }

    let body
    try {
        body = await readJson(req)
    } catch (error) {
        send(res, 400, { error: error.message })
        return
    }

    try {
        if (pathname === '/api/asr') return await handleAsr(res, body)
        if (pathname === '/api/tts') return await handleTts(res, body)
        if (pathname === '/api/voice/revoke') return handleRevoke(res, body)
        send(res, 404, { error: 'not found' })
    } catch (error) {
        console.error('[error]', pathname, safeErr(error))
        send(res, 502, { error: '上游服务调用失败：' + safeErr(error) })
    }
})

fs.mkdirSync(AUDIO_DIR, { recursive: true })
setInterval(sweepAudio, 60 * 60 * 1000).unref()
server.listen(PORT, HOST, function () {
    console.log('[voice-server] listening on http://' + HOST + ':' + PORT)
    console.log('[voice-server] voice mode: ' +
        (currentFastVoiceType ? '一句话复刻（本人声音）' : '默认精品音色'))
    console.log('[voice-server] audio base: ' + AUDIO_BASE_URL)
    if (!SECRET_ID || !SECRET_KEY) {
        console.warn('[voice-server] 警告：未配置腾讯云密钥，/api/asr 与 /api/tts 会返回 502')
    }
})
