// 自建服务端 ASR 代理的小程序端客户端（腾讯云一句话识别）。
// 与 utils/tts.js 共用同一个 HTTPS endpoint；录音由 wx.getRecorderManager() 采集，
// 本模块把录音文件读成 base64 提交给 /api/asr，返回整句识别文本。
//
// ── 服务端契约 ──────────────────────────────────────────────────────────
// POST {endpoint}/api/asr
//   request : { audioBase64, voiceFormat, sampleRate, sessionToken }
//   response: 200 { text }；非 200 / 超时一律视为失败，由调用方回到聆听。
//   服务端调用腾讯云 SentenceRecognition（Version 2019-06-14）：
//     EngSerViceType: '16k_zh'、SourceType: 1、VoiceFormat: voiceFormat、
//     Data: audioBase64、DataLen: Buffer.from(audioBase64,'base64').length（原始字节数）
//   官方限制：音频时长 ≤ 60s、文件 ≤ 3MB；PCM 需 16k / 16bit / 单声道 / 无头部。
//
// ── 微信侧硬性要求 ──────────────────────────────────────────────────────
// 1. endpoint 域名须加入小程序后台「request 合法域名」，HTTPS 且完成 ICP 备案；
//    开发者工具可勾「不校验合法域名」临时联调。
// 2. 录音需 scope.record 授权，隐私清单已声明 Record。
// 3. 不再依赖 WechatSI 插件：app.json 不声明任何插件，
//    从根上避开微信上传阶段的插件授权校验拒包。
//
// ── 与插件模式的差异 ────────────────────────────────────────────────────
// 一句话识别没有逐字实时流，因此不再有「边说边出字」的字幕；
// 发言结束由本地录音帧能量检测（见 voice.js）判定，停止录音后整句上屏。

const CONFIG = {
    endpoint: '',
    token: '',
    timeoutMs: 12000,
}

function configure(options) {
    const next = options || {}
    if (typeof next.endpoint === 'string') CONFIG.endpoint = next.endpoint
    if (typeof next.token === 'string') CONFIG.token = next.token
    if (typeof next.timeoutMs === 'number') CONFIG.timeoutMs = next.timeoutMs
}

// 服务端设置 API_TOKEN 时，这里带同一个值；未设置时保持无 header。
function buildHeader() {
    const header = { 'content-type': 'application/json' }
    if (CONFIG.token) header['x-voice-token'] = CONFIG.token
    return header
}

function isReady() {
    return CONFIG.endpoint.length > 0
}

function readAsBase64(filePath) {
    return new Promise(function (resolve, reject) {
        wx.getFileSystemManager().readFile({
            filePath: filePath,
            encoding: 'base64',
            success: function (res) {
                if (res && res.data) resolve(res.data)
                else reject(new Error('empty audio'))
            },
            fail: function (error) {
                reject(error || new Error('read audio failed'))
            },
        })
    })
}

function recognize(filePath, options) {
    const extra = options || {}
    return new Promise(function (resolve, reject) {
        if (!isReady()) {
            reject(new Error('asr disabled'))
            return
        }
        readAsBase64(filePath).then(function (audioBase64) {
            wx.request({
                url: CONFIG.endpoint.replace(/\/$/, '') + '/api/asr',
                method: 'POST',
                timeout: CONFIG.timeoutMs,
                header: buildHeader(),
                data: {
                    audioBase64: audioBase64,
                    voiceFormat: extra.voiceFormat || 'pcm',
                    sampleRate: extra.sampleRate || 16000,
                    sessionToken: extra.sessionToken || '',
                },
                success: function (res) {
                    const body = res && res.data
                    if (res.statusCode !== 200 || !body || typeof body.text !== 'string') {
                        reject(new Error('asr bad response'))
                        return
                    }
                    resolve(body.text.trim())
                },
                fail: function (error) {
                    reject(error || new Error('asr request failed'))
                },
            })
        }).catch(function (error) {
            reject(error || new Error('asr read failed'))
        })
    })
}

module.exports = { configure, isReady, recognize, readAsBase64, CONFIG }
