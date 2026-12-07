// 每轮语气路由：纯本地规则，不额外调用模型、不消耗 token。
// 目的：让 TA 根据「这一轮用户怎么说话」重新决定语气，而不是靠记住用户是谁来套固定人设。
// 输出只是给模型的一段 system 指令；诚实规则始终高于它。

const NEGATIVE = [
    '累', '烦', '难过', '难受', '崩溃', '焦虑', '压力', '委屈', '生气', '讨厌',
    '没劲', '不开心', '伤心', '孤独', '失眠', '疼', '生病', '想哭', '受不了',
    '撑不住', 'emo', '烦死', '心累', '憋屈', '上火',
]

const ADVICE = [
    '怎么办', '怎么弄', '怎么做', '如何', '建议', '该不该', '要不要', '帮我',
    '能不能', '可不可以', '你说', '你觉得', '支招', '指点', '拿主意',
]

const QUIET = [
    '随便', '都行', '算了', '不想说', '懒得', '没事', '嗯', '哦', '好吧',
    '就这样', '无所谓', '不知道', '唉',
]

const CORRECT = [
    '不是', '不对', '错了', '搞错', '记错', '我说的是', '我说的', '别这样说',
    '不要这样', '你理解错', '你说反',
]

const LIGHT = [
    '哈哈', '笑死', '绝了', '好玩', '有趣', '逗', 'yyds', '梗', '破防',
    '搞笑', '太逗', '乐死',
]

function containsAny(text, words) {
    for (let i = 0; i < words.length; i++) {
        if (text.indexOf(words[i]) >= 0) return true
    }
    return false
}

// "是不是"里的"不是"不是纠正；单独出现"不是"才是。
function isCorrecting(text) {
    if (containsAny(text, ['不对', '错了', '搞错', '记错', '我说的是'])) return true
    if (text.indexOf('是不是') >= 0 && text.indexOf('不是') >= 0 &&
        text.replace(/是不是/g, '').indexOf('不是') < 0) return false
    return containsAny(text, CORRECT)
}

const TONE_TEXT = {
    comfort: {
        name: '安抚',
        body: '先接住情绪，不要立刻讲道理或给建议。别分点、别说教，也别用"想开点"这类空话。',
    },
    practical: {
        name: '务实',
        body: '先给判断或结论，再补一两句理由和前提。信息不够就只问一个关键问题，不要罗列一堆可能性。',
    },
    quiet: {
        name: '安静陪伴',
        body: '用户现在不想多聊。回复要短，不追问、不鼓励、不总结，留白比填满更合适。',
    },
    correcting: {
        name: '纠正',
        body: '用户指出你说错了。直接承认并改口，不要辩解、不要重复原来的错误说法、不要长篇解释。',
    },
    light: {
        name: '轻快',
        body: '用户在玩笑或轻松语境。可以轻快回应，但不硬玩梗、不堆语气词、不刻意搞笑。',
    },
    warm: {
        name: '日常',
        body: '像老朋友一样自然回应，有话说话，不要客套开场，也不要每轮都问候。',
    },
}

// message 本轮用户原话；recentTurns 最近若干轮 [{role, content}]；now 当前时间。
function route(message, recentTurns, now) {
    const raw = String(message || '')
    const text = raw.toLowerCase().replace(/\s+/g, '')
    const turns = Array.isArray(recentTurns) ? recentTurns : []
    const date = now instanceof Date ? now : new Date()
    const hour = date.getHours()
    const lateNight = hour >= 23 || hour < 6

    let shortStreak = 0
    for (let i = turns.length - 1; i >= 0; i--) {
        const item = turns[i]
        if (!item || item.role !== 'user') continue
        const content = String(item.content || '').replace(/\s+/g, '')
        if (content.length <= 6) shortStreak++
        else break
    }
    if (text.length <= 6) shortStreak++

    const negative = containsAny(text, NEGATIVE)
    const advice = containsAny(text, ADVICE)
    const quiet = containsAny(text, QUIET)
    const correcting = isCorrecting(text)
    const light = containsAny(text, LIGHT)
    const question = (raw.match(/[?？]/g) || []).length

    let tone = 'warm'
    let length = 'medium'
    let askLimit = 1

    if (correcting) {
        tone = 'correcting'
        length = 'short'
        askLimit = 0
    } else if (negative && advice) {
        tone = 'practical'
        length = 'medium'
        askLimit = 1
    } else if (negative) {
        tone = 'comfort'
        length = 'short'
        askLimit = 1
    } else if (quiet) {
        tone = 'quiet'
        length = 'short'
        askLimit = 0
    } else if (advice || question > 0) {
        tone = 'practical'
        length = 'medium'
        askLimit = 1
    } else if (light) {
        tone = 'light'
        length = 'short'
        askLimit = 0
    }

    // 修饰项：深夜放轻；连续短回复就别追问；长消息允许稍长的回应。
    if (lateNight && tone !== 'correcting') {
        length = 'short'
        askLimit = 0
    }
    if (shortStreak >= 2) {
        length = 'short'
        askLimit = 0
    }
    if (text.length > 120) {
        length = 'medium'
    }

    return {
        tone: tone,
        length: length,
        askLimit: askLimit,
        lateNight: lateNight,
        shortStreak: shortStreak,
        signals: {
            negative: negative,
            advice: advice,
            quiet: quiet,
            correcting: correcting,
            light: light,
            question: question,
        },
    }
}

function toInstruction(state) {
    if (!state) return ''
    const preset = TONE_TEXT[state.tone] || TONE_TEXT.warm
    let text = '【本轮语气指令：' + preset.name + '】' + preset.body
    text += state.length === 'short' ? ' 这一轮控制在一到三句。' : ' 这一轮控制在三到六句。'
    if (state.askLimit === 0) text += ' 这一轮不要提问。'
    else text += ' 最多问一个问题。'
    if (state.lateNight) text += ' 现在是深夜，语气放轻、话说短。'
    text += ' 本轮指令优先于长期记忆里的风格偏好；若与诚实准则冲突，以诚实准则为准。'
    return text
}

module.exports = { route, toInstruction, TONE_TEXT }
