// 网络用语（梗）识别与注入：本地小词表，命中当前消息才进提示词。
// 边界：TA 不联网、模型知识有截止，最新梗它本来不知道。这里只做「用户用了一个已知词」的帮助，
// 不要求模型猜梗、造梗或解释梗；过期词条自动停用。

const SLANG = [
    { term: 'yyds', meaning: '“永远的神”的缩写，用来夸人或东西很厉害', expiresAt: null },
    { term: '破防', meaning: '情绪被触动、心里那道防线被突破', expiresAt: null },
    { term: 'emo', meaning: '情绪低落、有点伤感', expiresAt: null },
    { term: 'get', meaning: '理解、明白', expiresAt: null },
    { term: '内卷', meaning: '同行之间过度竞争、互相消耗', expiresAt: null },
    { term: '躺平', meaning: '降低欲望、不再拼命竞争', expiresAt: null },
    { term: '社恐', meaning: '社交时容易紧张、不自在', expiresAt: null },
    { term: '家人们', meaning: '网络直播语境里对听众的亲切称呼', expiresAt: null },
    { term: '绝绝子', meaning: '形容非常好、太棒了', expiresAt: '2026-06-30' },
    { term: '芭比q了', meaning: '网络谐音，表示“完蛋了”', expiresAt: '2026-03-31' },
]

function hasTerm(text, term) {
    const needle = String(term || '').toLowerCase()
    if (!needle) return false
    const index = text.indexOf(needle)
    if (index < 0) return false
    // 纯英文词要有边界，避免 target 里的 get 被当成梗。
    if (/^[a-z]+$/.test(needle)) {
        const before = index > 0 ? text[index - 1] : ''
        const after = index + needle.length < text.length ? text[index + needle.length] : ''
        if (/[a-z]/.test(before) || /[a-z]/.test(after)) return false
    }
    return true
}

function isExpired(item, now) {
    if (!item.expiresAt) return false
    const time = Date.parse(item.expiresAt)
    return !isNaN(time) && now.getTime() > time
}

function match(message, now) {
    const text = String(message || '').toLowerCase()
    const date = now instanceof Date ? now : new Date()
    const hits = []
    for (let i = 0; i < SLANG.length; i++) {
        const item = SLANG[i]
        if (!hasTerm(text, item.term)) continue
        if (isExpired(item, date)) continue
        hits.push({ term: item.term, meaning: item.meaning })
        if (hits.length >= 3) break
    }
    return hits
}

function toInstruction(hits) {
    if (!hits || hits.length === 0) return ''
    const parts = hits.map(function (item) { return '「' + item.term + '」：' + item.meaning })
    return '【当前消息里的网络用语】用户用了 ' + parts.join('；') +
        '。仅当你确定这就是用户的意思、且语气轻松相关时，才可自然呼应一次；不要解释这些词，' +
        '不要在坏消息、严肃话题或涉及健康财务的场景使用；拿不准就按字面认真回应，不要硬接梗。'
}

module.exports = { match, toInstruction, SLANG }
