// 自建服务端 TTS 代理的小程序端客户端（本人音色 / 指定人物声音）。
// 配置好 endpoint 后启用；voice.js 的 requestSpeech 统一走这里，单句失败只跳过该句、不中断通话。
//
// ── 服务端契约 ──────────────────────────────────────────────────────────
// POST {endpoint}/api/tts
//   request : { text, voiceId, lang, emotion, sessionToken }
//   response: 200 { audioUrl, cacheKey }；非 200 / 超时一律视为失败，由调用方回落。
//   服务端职责：托管腾讯云 SecretId/SecretKey 并调用 TextToVoice；
//               voiceId 非空时用一句话复刻音色（VoiceType=200000000 + FastVoiceType=voiceId），
//               为空时用默认精品音色；回复文本安全审核、按文本哈希缓存音频、限流与计费日志、
//               授权撤销时立即停用音色并删除已生成音频。小程序端绝不持有任何密钥。
//
// ── 微信侧硬性要求 ──────────────────────────────────────────────────────
// 1. endpoint 域名与 audioUrl 域名都必须加入小程序后台合法域名：
//    request 合法域名 + downloadFile 合法域名（InnerAudioContext 播放远程音频走后者）。
// 2. 域名须 HTTPS 且完成 ICP 备案。开发者工具可勾「不校验合法域名」临时联调。
// 3. 音频与界面需标注为 AI 合成语音；隐式标识由服务端/腾讯云侧写入。
//
// ── 授权前提 ────────────────────────────────────────────────────────────
// voiceId 只能来自已取得声音本人书面授权（建议同时留口述授权视频）并经平台审核的音色。
// 仅自己体验、不向公众提供服务，可减轻公众服务侧的备案/算法备案义务，
// 但腾讯云控制台仍会要求提交本人授权材料，不能省略。

// voiceId 为空 = 通用精品音色；填入一句话复刻音色 ID = 本人声音。
const CONFIG = {
    enabled: false,
    endpoint: '',
    voiceId: '',
    token: '',
    timeoutMs: 12000,
}

function configure(options) {
    const next = options || {}
    if (typeof next.enabled === 'boolean') CONFIG.enabled = next.enabled
    if (typeof next.endpoint === 'string') CONFIG.endpoint = next.endpoint
    if (typeof next.voiceId === 'string') CONFIG.voiceId = next.voiceId
    if (typeof next.token === 'string') CONFIG.token = next.token
    if (typeof next.timeoutMs === 'number') CONFIG.timeoutMs = next.timeoutMs
}

// 服务端设置 API_TOKEN 时，这里带同一个值；未设置时保持无 header。
function buildHeader() {
    const header = { 'content-type': 'application/json' }
    if (CONFIG.token) header['x-voice-token'] = CONFIG.token
    return header
}

function isEnabled() {
    return CONFIG.enabled && CONFIG.endpoint.length > 0
}

function synthesize(text, options) {
    return new Promise(function (resolve, reject) {
        if (!isEnabled()) {
            reject(new Error('tts disabled'))
            return
        }
        if (!text) {
            reject(new Error('empty text'))
            return
        }
        const extra = options || {}
        const base = CONFIG.endpoint.replace(/\/$/, '')
        wx.request({
            url: base + '/api/tts',
            method: 'POST',
            timeout: CONFIG.timeoutMs,
            header: buildHeader(),
            data: {
                text: text,
                voiceId: extra.voiceId || CONFIG.voiceId,
                lang: extra.lang || 'zh-CN',
                emotion: extra.emotion || 'neutral',
                sessionToken: extra.sessionToken || '',
            },
            success: function (res) {
                const body = res && res.data
                if (res.statusCode !== 200 || !body || !body.audioUrl) {
                    reject(new Error('tts bad response'))
                    return
                }
                resolve(body.audioUrl)
            },
            fail: function (error) {
                reject(error || new Error('tts request failed'))
            },
        })
    })
}

module.exports = { configure, isEnabled, synthesize, CONFIG }
