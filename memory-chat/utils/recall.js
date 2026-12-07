// 轻量长期记忆召回：按当前输入，从跨会话历史里找出相关的旧对话片段。
// 这是关键词/二元组打分，不是向量检索；完整历史仍永久保存在云端，可随时回看。
const STOP = [
    '的', '了', '是', '我', '你', '他', '她', '它', '在', '有', '和', '就', '不', '也',
    '都', '要', '这', '那', '吗', '呢', '吧', '啊', '把', '被', '给', '对', '与', '及',
    '一个', '什么', '怎么', '可以', '如何', '请', '帮', '想', '觉得', '一下', '现在',
    '今天', '时候', '我们', '你们', '他们', '自己', '还是', '但是', '因为', '所以',
]

function grams(text) {
    const source = String(text || '').toLowerCase()
    const compact = source.replace(/[^0-9a-z\u4e00-\u9fa5]+/g, '')
    const out = []
    for (let i = 0; i < compact.length - 1; i++) {
        const piece = compact.slice(i, i + 2)
        if (STOP.indexOf(piece) >= 0) continue
        out.push(piece)
    }
    const words = source.match(/[a-z]{3,}/g) || []
    return out.concat(words)
}

function scoreText(queryGrams, text) {
    const target = grams(text)
    const seen = {}
    let score = 0
    for (let i = 0; i < target.length; i++) {
        if (queryGrams[target[i]] && !seen[target[i]]) {
            seen[target[i]] = true
            score += 1
        }
    }
    return score
}

// history: 按时间正序的消息数组 [{ role, content }]
function recall(history, query, limit) {
    const q = grams(query)
    if (q.length === 0 || !history || history.length === 0) return []
    const qset = {}
    for (let i = 0; i < q.length; i++) qset[q[i]] = true

    const scored = []
    for (let i = 0; i < history.length; i++) {
        const item = history[i]
        if (!item || item.role !== 'user' || !item.content) continue
        const next = history[i + 1]
        // 给片段加边界标注：只代表当时说过的话，且 TA 过去的回复不能当作事实依据，
        // 避免模型把旧回复（可能本身就不准确）当成已确认信息继续发挥。
        const text = '【过去的对话片段，只代表当时说过的话】\n用户：' + String(item.content).slice(0, 400) +
            (next && next.role === 'assistant' && next.content
                ? '\nTA 当时回复（不是事实依据）：' + String(next.content).slice(0, 360)
                : '')
        const score = scoreText(qset, item.content)
        if (score > 0) scored.push({ score: score, text: text, index: i })
    }
    scored.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score
        return b.index - a.index
    })

    const picked = []
    const used = {}
    const max = limit || 3
    for (let i = 0; i < scored.length && picked.length < max; i++) {
        const item = scored[i]
        if (used[item.index]) continue
        used[item.index] = true
        picked.push(item.text.slice(0, 600))
    }
    return picked
}

module.exports = { recall }
