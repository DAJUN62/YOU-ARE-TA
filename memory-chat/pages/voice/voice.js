const store = require('../../utils/store')
const chat = require('../../utils/chat')
const recall = require('../../utils/recall')
const toneRouter = require('../../utils/tone')
const slang = require('../../utils/slang')
const { TurnController, VadGate, splitForSpeech } = require('../../utils/turn-taking')
const asr = require('../../utils/asr')
const tts = require('../../utils/tts')

// 语音服务端配置：ASR 与 TTS 共用同一个 HTTPS 域名，密钥只在服务端。
// 1) 把 voice-server 部署好，把 https 域名填到 endpoint；
// 2) voiceId 留空即可先用腾讯云默认精品音色出声；
// 3) 在腾讯云控制台用本人 10–20 秒音频生成「一句话复刻音色」，把音色 ID 填到 voiceId，
//    服务端就会改用本人声音（VoiceType=200000000 + FastVoiceType=voiceId）。
// 域名必须同时加入小程序后台：request 合法域名 + downloadFile 合法域名（后者用于播放音频）。
const VOICE_SERVER = {
    endpoint: '',
    voiceId: '',
    // 服务端 .env 设置了 API_TOKEN 时，把同一个值填到这里（可选，仅自己体验可留空）
    token: '',
}

const VOICE_READY = VOICE_SERVER.endpoint.length > 0
asr.configure({ endpoint: VOICE_SERVER.endpoint, token: VOICE_SERVER.token })
tts.configure({
    enabled: VOICE_READY,
    endpoint: VOICE_SERVER.endpoint,
    voiceId: VOICE_SERVER.voiceId,
    token: VOICE_SERVER.token,
})

// 录音帧能量阈值（PCM 16bit 平均绝对幅度）。取偏低值：
// 宁可把环境噪声当成「还在说」而晚一点结束，也绝不提前截断用户。
// 极端情况下仍有两层兜底：TurnController.maxUtteranceMs 与 RecorderManager.duration。
const VAD_THRESHOLD = 260
const RECORD_DURATION_MS = 20000
const RECORD_SAMPLE_RATE = 16000

const STATE_TEXT = {
    idle: '准备好了，点下面的按钮开始',
    listening: '我在听，你慢慢说',
    settling: '我在听，你慢慢说',
    thinking: '让我想想…',
    speaking: '我在说…',
    ended: '聊到这儿',
}

function newConversationId() {
    const hex = '0123456789abcdef'
    let value = ''
    for (let i = 0; i < 36; i++) {
        if (i === 8 || i === 13 || i === 18 || i === 23) value += '-'
        else if (i === 14) value += '4'
        else value += hex[Math.floor(Math.random() * 16)]
    }
    return value
}

function describe(error) {
    if (!error) return '出了点问题'
    const code = error.code || (error.error && error.error.code) || ''
    const message = error.message || (error.error && error.error.message) || ''
    if (code.indexOf('quota_') === 0) return '额度暂时用完了，稍后再试'
    if (code.indexOf('gateway_') === 0 || code.indexOf('model_') === 0) return '模型暂时不可用，稍后再试'
    return message || '出了点问题'
}

Page({
    data: {
        authState: 'checking',
        prepared: false,
        preparing: false,
        active: false,
        state: 'idle',
        stateText: STATE_TEXT.idle,
        listening: false,
        thinking: false,
        speaking: false,
        orbText: '·',
        partialText: '',
        lastUserText: '',
        replyText: '',
        errorText: '',
        voiceReady: VOICE_READY,
        memoryCount: 0,
    },

    onLoad() {
        this.turns = []
        this.memories = []
        this.globalHistory = []
        this.speechQueue = []
        this.pendingUserTexts = []
        this.roundCount = 0
        this.asrErrors = 0
        this.ttsWarned = false
    },

    onShow() {
        this.restore()
    },

    onUnload() {
        this.teardown()
    },

    teardown() {
        if (this.turn) this.turn.stop()
        this.stopAudio()
        if (this.recorder) {
            try {
                this.recorder.stop()
            } catch (error) {
                // 未在录音
            }
        }
    },

    async restore() {
        this.setData({ authState: 'checking' })
        const result = await getApp().ensureSession()
        const session = result && result.data
        const error = result && result.error
        if (error || !session) {
            getApp().resetSession()
            this.setData({ authState: 'signed-out' })
            return
        }
        this.session = session
        this.setData({ authState: 'signed-in' })
        if (!this.data.prepared) await this.prepare()
    },

    onSignedIn() {
        getApp().resetSession()
        this.restore()
    },

    // 进入页面就把会话、记忆、历史备好，点「开始」时不需要再做任何准备动作
    async prepare() {
        this.setData({ preparing: true, errorText: '' })
        const mem = await store.listMemories()
        const all = await store.listRecentMessages(300)
        const conv = await store.listConversations()
        if (mem.error || all.error || conv.error) {
            this.setData({ preparing: false, errorText: '准备失败，请重新进入页面' })
            return
        }
        this.memories = mem.data || []
        this.globalHistory = (all.data || []).slice().reverse()

        const rows = conv.data || []
        let target = null
        for (let i = 0; i < rows.length; i++) {
            if (rows[i].title === '语音聊天') {
                target = rows[i]
                break
            }
        }
        if (target) {
            this.cid = target.conversation_id
            this.convId = target.id
            const msgs = await store.listMessages(this.cid)
            if (!msgs.error) {
                this.turns = (msgs.data || [])
                    .map(function (m) { return { role: m.role, content: m.content } })
                    .slice(-60)
            }
        } else {
            this.cid = newConversationId()
            const created = await store.createConversation(this.cid, '语音聊天')
            if (created.error || !created.data || created.data.length === 0) {
                this.setData({ preparing: false, errorText: '会话创建失败，请重试' })
                return
            }
            this.convId = created.data[0].id
        }
        this.setData({
            prepared: true,
            preparing: false,
            memoryCount: this.memories.length,
        })
    },

    // 不再使用 WechatSI 插件：录音用 RecorderManager，识别与合成走自建服务端。
    // app.json 也因此不声明任何插件，避免微信上传阶段的插件授权校验拒包。
    initRecorder() {
        if (!VOICE_READY) {
            this.setData({
                voiceReady: false,
                errorText: '语音服务端还没配置好：填入服务端 HTTPS 域名后即可使用。文字聊天和记忆照常可用。',
            })
            return false
        }
        if (this.recorder) return true
        try {
            const recorder = wx.getRecorderManager()
            recorder.onStart(() => {})
            recorder.onFrameRecorded((res) => this.handleFrame(res))
            recorder.onStop((res) => this.handleRecordStop(res))
            recorder.onError(() => {
                if (!this.data.active || (this.turn && this.turn.isEnded())) return
                this.asrErrors = (this.asrErrors || 0) + 1
                if (this.asrErrors >= 3) {
                    this.setData({ errorText: '录音连续失败，已结束聊天。请检查麦克风权限。' })
                    this.onEndChat()
                    return
                }
                if (this.turn) this.turn.fail()
            })

            const ctx = wx.createInnerAudioContext()
            ctx.onEnded(() => this.playNext())
            ctx.onError(() => this.playNext())

            this.recorder = recorder
            this.audioCtx = ctx
            return true
        } catch (error) {
            this.setData({
                voiceReady: false,
                errorText: '录音能力初始化失败，请用真机体验。文字聊天不受影响。',
            })
            return false
        }
    },

    // 录音帧能量检测：有声音就刷新活跃时间，短暂停顿不结束，持续静音才由状态机判定说完。
    handleFrame(res) {
        if (!this.turn || this.turn.isEnded()) return
        const buffer = res && res.frameBuffer
        if (!buffer || buffer.byteLength < 2) return
        const samples = new Int16Array(buffer, 0, Math.floor(buffer.byteLength / 2))
        if (!samples.length) return
        let sum = 0
        for (let i = 0; i < samples.length; i++) sum += Math.abs(samples[i])
        const avg = sum / samples.length
        // 四态 VAD 去抖：连续帧确认 + 音量平滑，抖动的一两帧不再触发/截断。
        // 只要处于「说话中」或「停顿待确认」，就算作活跃，刷新结束计时。
        const gate = this.vadGate || (this.vadGate = new VadGate({ threshold: VAD_THRESHOLD }))
        const result = gate.push(avg)
        if (result.speaking || result.justStarted) this.turn.onVoiceActivity()
    },

    handleRecordStop(res) {
        if (!this.turn || this.turn.isEnded() || !this.data.active) return
        const path = res && res.tempFilePath
        if (!path) {
            this.setData({ errorText: '没录到声音，再说一次就好' })
            this.turn.fail()
            return
        }
        this.submitAsr(path)
    },

    // 停止录音后把整段音频交给服务端一句话识别，拿到整句文本再提交给状态机。
    submitAsr(path) {
        const session = this.session || {}
        asr.recognize(path, {
            voiceFormat: 'pcm',
            sampleRate: RECORD_SAMPLE_RATE,
            sessionToken: session.access_token || session.accessToken || '',
        }).then((text) => {
            if (!this.turn || this.turn.isEnded()) return
            this.turn.commit(text)
        }).catch(() => {
            if (!this.turn || this.turn.isEnded()) return
            this.asrErrors = (this.asrErrors || 0) + 1
            this.setData({ errorText: '没听清，再说一次就好' })
            this.turn.fail()
        })
    },

    ensureRecordAuth() {
        return new Promise((resolve) => {
            wx.getSetting({
                success: (res) => {
                    const setting = res.authSetting || {}
                    if (setting['scope.record'] === false) {
                        wx.showModal({
                            title: '需要麦克风',
                            content: '请在设置里允许使用麦克风，才能语音聊天。',
                            confirmText: '去设置',
                            success: (r) => {
                                if (r.confirm) {
                                    wx.openSetting({ success: () => resolve(false) })
                                } else {
                                    resolve(false)
                                }
                            },
                        })
                        return
                    }
                    if (setting['scope.record'] === true) {
                        resolve(true)
                        return
                    }
                    wx.authorize({
                        scope: 'scope.record',
                        success: () => resolve(true),
                        fail: () => {
                            this.setData({ errorText: '麦克风权限被拒绝，无法开始语音聊天' })
                            resolve(false)
                        },
                    })
                },
                fail: () => resolve(false),
            })
        })
    },

    // 单击切换：未通话时开启，通话中再次单击关闭。不采用长按说话。
    onToggleChat() {
        if (!this.data.voiceReady) {
            this.setData({ errorText: '语音服务端还没配置好，文字聊天和记忆照常可用。' })
            return
        }
        if (this.data.active) {
            this.onEndChat()
            return
        }
        this.onStartChat()
    },

    async onStartChat() {
        if (!this.data.prepared || this.data.active || this.data.preparing) return
        if (!this.initRecorder()) return
        const allowed = await this.ensureRecordAuth()
        if (!allowed) return
        this.asrErrors = 0
        this.ttsWarned = false
        this.buildController()
        this.setData({
            active: true,
            partialText: '',
            lastUserText: '',
            replyText: '',
            errorText: '',
        })
        this.turn.start()
    },

    buildController() {
        if (this.turn) this.turn.stop()
        const turn = new TurnController()
        turn.on('state', (state) => {
            const orbText = (state === 'listening' || state === 'settling') ? '听'
                : (state === 'thinking' ? '想' : (state === 'speaking' ? '说' : '·'))
            this.setData({
                state: state,
                stateText: STATE_TEXT[state] || '',
                listening: state === 'listening' || state === 'settling',
                thinking: state === 'thinking',
                speaking: state === 'speaking',
                orbText: orbText,
            })
        })
        turn.on('listen', () => {
            this.setData({ partialText: '' })
            // 新一轮聆听重置 VAD 状态，避免上一轮的平滑值与帧计数带过来
            if (this.vadGate) this.vadGate.reset()
            try {
                this.recorder.start({
                    duration: RECORD_DURATION_MS,
                    sampleRate: RECORD_SAMPLE_RATE,
                    numberOfChannels: 1,
                    format: 'PCM',
                    frameSize: 4,
                })
            } catch (error) {
                // 已在录音或录音未就绪，由 onError / 时长兜底接管
            }
        })
        turn.on('partial', (text) => {
            this.setData({ partialText: text })
        })
        turn.on('listenAgain', () => {})
        turn.on('stopRecord', () => {
            if (!this.recorder) return
            try {
                this.recorder.stop()
            } catch (error) {
                // 已经停止
            }
        })
        turn.on('stopAudio', () => this.stopAudio())
        turn.on('discard', (message) => {
            this.setData({ partialText: '', replyText: message })
            wx.showToast({ title: message, icon: 'none' })
        })
        turn.on('commit', (payload) => this.runReply(payload.text))
        this.turn = turn
    },

    async runReply(userText) {
        this.setData({
            partialText: '',
            lastUserText: userText,
            replyText: '',
            errorText: '',
        })
        store.addMessage(this.cid, 'user', userText).catch(() => {})
        this.pendingUserTexts.push(userText)
        let streamed = ''
        let lastLen = 0
        let lastRender = 0
        try {
            const model = await chat.resolveModel()
            const recalled = recall.recall(this.globalHistory, userText, 3)
            const systemPrompt = chat.buildSystemPrompt({
                memories: this.memories,
                recalled: recalled,
                voice: true,
                tone: toneRouter.route(userText, this.turns || [], new Date()),
                slang: slang.match(userText),
            })
            // turns 里带着本会话全部历史，保证不脱节、不重复
            const messages = chat.buildMessages(systemPrompt, this.turns, userText)
            const full = await chat.streamChat({
                model: model,
                messages: messages,
                conversationId: this.cid,
                onDelta: (delta) => {
                    streamed += delta
                    const now = Date.now()
                    if (streamed.length - lastLen >= 12 || now - lastRender >= 250) {
                        lastLen = streamed.length
                        lastRender = now
                        this.setData({ replyText: streamed })
                    }
                },
            })
            const reply = String(full || streamed).trim()
            if (!reply) {
                this.setData({ errorText: '这次没答上来，再说一次就好' })
                this.turn.fail()
                return
            }
            this.setData({ replyText: reply })

            this.turns.push({ role: 'user', content: userText })
            this.turns.push({ role: 'assistant', content: reply })
            if (this.turns.length > 60) this.turns = this.turns.slice(-60)
            this.globalHistory = this.globalHistory.concat([
                { role: 'user', content: userText },
                { role: 'assistant', content: reply },
            ])
            store.addMessage(this.cid, 'assistant', reply).catch(() => {})
            store.updateConversation(this.convId, { updated_at: new Date().toISOString() }).catch(() => {})
            this.harvest(reply)
            this.speak(reply)
        } catch (error) {
            this.setData({ errorText: describe(error) })
            if (this.turn) this.turn.fail()
        }
    },

    // 语音轮次通常比文字密，记忆抽取每 3 轮做一次，避免为每句话都多跑一次模型
    async harvest(replyText) {
        this.roundCount = (this.roundCount || 0) + 1
        if (this.roundCount % 3 !== 0) return
        const userText = (this.pendingUserTexts || []).join('\n').slice(-1200)
        this.pendingUserTexts = []
        try {
            const model = await chat.resolveModel()
            const items = await chat.extractMemories({
                model: model,
                userText: userText,
                assistantText: replyText,
                existing: this.memories,
            })
            if (!items || items.length === 0) return
            for (let i = 0; i < items.length; i++) {
                const result = await store.addMemory(items[i].content, items[i].category, this.cid)
                if (!result.error && result.data && result.data[0]) {
                    this.memories = this.memories.concat([result.data[0]])
                }
            }
            this.setData({ memoryCount: this.memories.length })
        } catch (error) {
            // 记忆沉淀失败不打断对话
        }
    },

    speak(text) {
        const chunks = splitForSpeech(text)
        if (!chunks.length) {
            if (this.turn) this.turn.finishSpeaking()
            return
        }
        this.speechQueue = chunks
        if (this.turn) this.turn.beginSpeaking()
        this.playNext()
    },

    // 音源适配点：统一走自建服务端 /api/tts。单句失败只跳过该句，通话不中断。
    // 小程序端不得存放腾讯云密钥，也不得绕过微信 request 合法域名直连外部服务。
    requestSpeech(content, done) {
        if (!tts.isEnabled()) {
            done('')
            return
        }
        const session = this.session || {}
        tts.synthesize(content, {
            lang: 'zh-CN',
            emotion: 'neutral',
            sessionToken: session.access_token || session.accessToken || '',
        }).then((src) => {
            done(src || '')
        }).catch(() => {
            if (!this.ttsWarned) {
                this.ttsWarned = true
                this.setData({ errorText: '语音合成暂时没成功，先看文字回复' })
            }
            done('')
        })
    },

    playNext() {
        if (!this.turn || this.turn.isEnded()) return
        if (!this.speechQueue || this.speechQueue.length === 0) {
            this.turn.finishSpeaking()
            return
        }
        const content = this.speechQueue.shift()
        this.requestSpeech(content, (src) => {
            if (!this.turn || this.turn.isEnded()) return
            if (!src || !this.audioCtx) {
                this.playNext()
                return
            }
            this.audioCtx.src = src
            this.audioCtx.play()
        })
    },

    stopAudio() {
        this.speechQueue = []
        if (this.audioCtx) {
            try {
                this.audioCtx.stop()
            } catch (error) {
                // 未在播放
            }
        }
    },

    onEndChat() {
        if (this.turn) this.turn.stop()
        this.stopAudio()
        this.setData({
            active: false,
            state: 'ended',
            stateText: STATE_TEXT.ended,
            listening: false,
            thinking: false,
            speaking: false,
            orbText: '·',
            partialText: '',
        })
    },

    onOpenChat() {
        wx.navigateTo({ url: '/pages/index/index' })
    },
})
