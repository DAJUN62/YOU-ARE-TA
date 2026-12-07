// 语音轮次控制：把「什么时候算用户说完了」从页面逻辑里独立出来。
// 核心原则：只有出现明确的发言结束信号（持续静音）才提交，短暂停顿一律继续听；
// 机器人思考与说话期间不监听、不插话；说完自动回到聆听，形成连续对话。

const DEFAULTS = {
    silenceMs: 1100,        // 最后一个新字之后，静音多久才判定说完
    minSpeechMs: 650,       // 从开口起至少说这么久，避免刚出声就被截断
    maxUtteranceMs: 20000,  // 单轮上限，防止一直不结束
    noSpeechMs: 4000,       // 一直没开口，重新等待（不提交、不插话）
    tickMs: 100,
    asrTimeoutMs: 10000,    // 等服务端 ASR 结果的兜底超时，防止网络请求卡死
    postSpeakGapMs: 350,    // 机器人说完到重新聆听的自然间隙
}

const STATE = {
    IDLE: 'idle',
    LISTENING: 'listening',
    SETTLING: 'settling',
    THINKING: 'thinking',
    SPEAKING: 'speaking',
    ENDED: 'ended',
}

// 借鉴 pipecat 的 VAD 四态机：QUIET → STARTING → SPEAKING → STOPPING → QUIET。
// 用「连续帧计数」取代单帧阈值，抖动的一两帧不会立刻改变状态，减少误判停顿与插话。
const VAD_STATE = {
    QUIET: 'quiet',
    STARTING: 'starting',
    SPEAKING: 'speaking',
    STOPPING: 'stopping',
}

const VAD_DEFAULTS = {
    threshold: 260,          // 能量门槛（沿用 TA 原值）
    startFrames: 2,          // 连续几帧超门槛才确认「开始说话」
    stopFrames: 12,          // 连续几帧低于门槛才确认「说完了」（比 pipecat 长，中文说话停顿更多）
    smoothing: 0.2,          // 指数平滑系数，抑制单帧尖峰
}

// 每帧喂入能量值，返回稳定后的 VAD 状态。纯函数式状态机，便于单测。
class VadGate {
    constructor(options) {
        this.cfg = Object.assign({}, VAD_DEFAULTS, options || {})
        this.state = VAD_STATE.QUIET
        this.startCount = 0
        this.stopCount = 0
        this.prevEnergy = 0
    }

    reset() {
        this.state = VAD_STATE.QUIET
        this.startCount = 0
        this.stopCount = 0
        this.prevEnergy = 0
    }

    // energy: 当前帧的平均振幅；返回 { state, speaking, justStarted, justStopped }
    push(energy) {
        const e = Number(energy) || 0
        // 指数平滑：value = a*new + (1-a)*prev
        const smoothed = this.cfg.smoothing * e + (1 - this.cfg.smoothing) * this.prevEnergy
        this.prevEnergy = smoothed
        const active = smoothed >= this.cfg.threshold
        const before = this.state
        let justStarted = false
        let justStopped = false

        if (active) {
            if (this.state === VAD_STATE.QUIET) {
                this.state = VAD_STATE.STARTING
                this.startCount = 1
            } else if (this.state === VAD_STATE.STARTING) {
                this.startCount += 1
            } else if (this.state === VAD_STATE.STOPPING) {
                // 停顿中被新的声音打断，回到说话
                this.state = VAD_STATE.SPEAKING
                this.stopCount = 0
            }
            if (this.state === VAD_STATE.STARTING && this.startCount >= this.cfg.startFrames) {
                this.state = VAD_STATE.SPEAKING
                this.startCount = 0
                justStarted = true
            }
        } else {
            if (this.state === VAD_STATE.STARTING) {
                this.state = VAD_STATE.QUIET
                this.startCount = 0
            } else if (this.state === VAD_STATE.SPEAKING) {
                this.state = VAD_STATE.STOPPING
                this.stopCount = 1
            } else if (this.state === VAD_STATE.STOPPING) {
                this.stopCount += 1
            }
            if (this.state === VAD_STATE.STOPPING && this.stopCount >= this.cfg.stopFrames) {
                this.state = VAD_STATE.QUIET
                this.stopCount = 0
                justStopped = true
            }
        }

        return {
            state: this.state,
            speaking: this.state === VAD_STATE.SPEAKING || this.state === VAD_STATE.STOPPING,
            justStarted: justStarted,
            justStopped: justStopped,
            changed: before !== this.state,
            energy: smoothed,
        }
    }
}

function splitForSpeech(text) {
    const source = String(text || '').replace(/\s+/g, ' ').trim()
    if (!source) return []
    const marks = '。！？!?；;'
    const pieces = []
    let sentence = ''
    for (let i = 0; i < source.length; i++) {
        sentence += source[i]
        if (marks.indexOf(source[i]) >= 0) {
            if (sentence.trim()) pieces.push(sentence.trim())
            sentence = ''
        }
    }
    if (sentence.trim()) pieces.push(sentence.trim())
    const chunks = []
    let buffer = ''
    for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i].trim()
        if (buffer && (buffer.length + piece.length) > 90) {
            chunks.push(buffer)
            buffer = ''
        }
        buffer += piece
        if (buffer.length >= 70) {
            chunks.push(buffer)
            buffer = ''
        }
    }
    if (buffer) chunks.push(buffer)
    return chunks.slice(0, 5)
}

class TurnController {
    constructor(options) {
        this.cfg = Object.assign({}, DEFAULTS, options || {})
        this.state = STATE.IDLE
        this.callbacks = {}
        this.timer = null
        this.awaitingFinal = false
        this.resetUtterance()
    }

    on(name, fn) {
        this.callbacks[name] = fn
        return this
    }

    emit(name, payload) {
        const fn = this.callbacks[name]
        if (fn) fn(payload)
    }

    resetUtterance() {
        this.text = ''
        this.pendingText = ''
        this.firstSpeechAt = 0
        this.lastSpeechAt = 0
        this.startedAt = 0
        this.hasSpeech = false
        this.awaitingFinal = false
    }

    setState(next) {
        if (this.state === next) return
        this.state = next
        this.emit('state', next)
    }

    isEnded() {
        return this.state === STATE.ENDED
    }

    start() {
        if (this.state === STATE.ENDED) return
        this.clearTimer()
        this.resetUtterance()
        this.startedAt = Date.now()
        this.setState(STATE.LISTENING)
        this.emit('listen')
        this.loop()
    }

    // 实时识别结果：只要有新内容，就重置静音计时；文本没变化则让计时自然累积。
    onPartial(text) {
        if (this.state !== STATE.LISTENING && this.state !== STATE.SETTLING) return
        const value = String(text || '').trim()
        this.emit('partial', value)
        if (!value || value === this.text) return
        const now = Date.now()
        if (!this.hasSpeech) {
            this.hasSpeech = true
            this.firstSpeechAt = now
            this.setState(STATE.SETTLING)
        }
        this.text = value
        this.lastSpeechAt = now
    }

    // 自建 ASR 没有实时识别流，改由录音帧能量检测驱动：
    // 检测到声音就刷新活跃时间，短暂停顿不结束，持续静音达到阈值才 finish()。
    onVoiceActivity() {
        if (this.state !== STATE.LISTENING && this.state !== STATE.SETTLING) return
        const now = Date.now()
        if (!this.hasSpeech) {
            this.hasSpeech = true
            this.firstSpeechAt = now
            this.setState(STATE.SETTLING)
        }
        this.lastSpeechAt = now
    }

    loop() {
        this.clearTimer()
        this.timer = setInterval(() => this.tick(), this.cfg.tickMs)
    }

    tick() {
        if (this.state === STATE.ENDED || this.state === STATE.THINKING || this.state === STATE.SPEAKING) return
        if (this.awaitingFinal) return
        const now = Date.now()

        if (!this.hasSpeech) {
            if (now - this.startedAt >= this.cfg.noSpeechMs) {
                this.startedAt = now
                this.emit('listenAgain')
            }
            return
        }

        const speechDuration = now - this.firstSpeechAt
        const silentFor = now - this.lastSpeechAt

        // 说得还不够久，即使有短暂停顿也不结束，避免截断用户
        if (speechDuration < this.cfg.minSpeechMs) return

        if (silentFor >= this.cfg.silenceMs || speechDuration >= this.cfg.maxUtteranceMs) {
            this.finish()
        }
    }

    // 请求停止录音；最终文本来自服务端 ASR，由外部调用 commit(finalText) 提交。
    // 这里不再用中间结果兜底，只留一个较长的超时防止请求卡死。
    finish() {
        if (this.awaitingFinal || this.isEnded()) return
        this.awaitingFinal = true
        this.clearTimer()
        this.pendingText = this.text.trim()
        this.timer = setTimeout(() => {
            if (this.awaitingFinal) this.commit(this.pendingText)
        }, this.cfg.asrTimeoutMs)
        this.emit('stopRecord')
    }

    commit(finalText) {
        if (this.isEnded()) return
        this.awaitingFinal = false
        this.clearTimer()
        const text = String(finalText || this.pendingText || '').trim()
        if (!text) {
            this.emit('discard', '没听清，再说一次就好')
            this.fail()
            return
        }
        this.setState(STATE.THINKING)
        this.emit('commit', { text: text })
    }

    beginSpeaking() {
        if (this.isEnded()) return
        this.clearTimer()
        this.setState(STATE.SPEAKING)
    }

    // 机器人说完，自动回到聆听——连续对话不需要用户再点一次
    finishSpeaking() {
        if (this.isEnded()) return
        this.beginReplyGap(() => {
            if (!this.isEnded()) this.start()
        })
    }

    // 生成失败也要回到聆听，不能卡在「思考中」
    fail() {
        if (this.isEnded()) return
        this.beginReplyGap(() => {
            if (!this.isEnded()) this.start()
        })
    }

    beginReplyGap(fn) {
        this.clearTimer()
        this.timer = setTimeout(fn, this.cfg.postSpeakGapMs)
    }

    stop() {
        this.clearTimer()
        this.awaitingFinal = false
        this.setState(STATE.ENDED)
        this.emit('stopRecord')
        this.emit('stopAudio')
        this.resetUtterance()
    }

    clearTimer() {
        if (this.timer) {
            clearInterval(this.timer)
            clearTimeout(this.timer)
            this.timer = null
        }
    }
}

module.exports = { TurnController, STATE, DEFAULTS, splitForSpeech, VadGate, VAD_STATE, VAD_DEFAULTS }
