// 多信号旧对话召回：借鉴 mem0 的混合检索思路，但全部在本地完成，不依赖向量库。
// 三路信号融合（与 mem0 scoring.py 的 combine 思路一致）：
//   1) 词汇信号：中文二元组 + 英文词，做 BM25 风格归一化后作为基础分；
//   2) 专名信号：从当前输入抽出的专名/数字/英文缩写，命中旧片段则加权（借鉴 entity boost）；
//   3) 时间信号：越近的片段权重越高，但只作为温和加分，不让旧事彻底消失（借鉴 temporal reasoning）。
// 诚实性护栏不变：只召回「用户当时说过的话」作依据；TA 过去的回复始终标注「不是事实依据」。
const STOP = [
    '的', '了', '是', '我', '你', '他', '她', '它', '在', '有', '和', '就', '不', '也',
    '都', '要', '这', '那', '吗', '呢', '吧', '啊', '把', '被', '给', '对', '与', '及',
    '一个', '什么', '怎么', '可以', '如何', '请', '帮', '想', '觉得', '一下', '现在',
    '今天', '时候', '我们', '你们', '他们', '自己', '还是', '但是', '因为', '所以',
]

const LEXICAL_WEIGHT = 1.0
const ENTITY_WEIGHT = 0.5      // 对应 mem0 的 ENTITY_BOOST_WEIGHT
const RECENCY_WEIGHT = 0.25    // 时间信号只做温和加权，避免压掉真正相关的旧事
const RECENCY_HALF_LIFE_DAYS = 60
const MIN_SCORE = 0.08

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

// 专名/实体：英文缩写与长词、连续数字、书名号或引号内的内容。
// 这类词信息密度高，命中时比普通二元组更能说明「是同一件事」（借鉴 mem0 entity linking）。
function entities(text) {
    const source = String(text || '')
    const out = []
    const words = source.match(/[A-Za-z][A-Za-z0-9]{2,}/g) || []
    for (let i = 0; i < words.length; i++) out.push(words[i].toLowerCase())
    const nums = source.match(/\d{2,}/g) || []
    for (let i = 0; i < nums.length; i++) out.push(nums[i])
    const quoted = source.match(/[《「“"]([^》」”"]{2,20})[》」”"]/g) || []
    for (let i = 0; i < quoted.length; i++) {
        const inner = quoted[i].replace(/^[《「“"]|[》」”"]$/g, '')
        if (inner) out.push(inner.toLowerCase())
    }
    return out
}

function tokenCount(text) {
    const list = grams(text)
    const map = {}
    for (let i = 0; i < list.length; i++) map[list[i]] = true
    return Object.keys(map).length
}

// 归一化到 [0,1]：sigmoid 与 mem0 normalize_bm25 同构。
// 注意 mem0 的 midpoint=5~12 是按英文 BM25 原始分标定的；中文二元组打分量级小得多，
// 所以这里不用固定值，而是按本轮候选池的实际最高分自适应取中点，避免把所有片段压到接近 0。
function sigmoid(raw, midpoint, steepness) {
    return 1 / (1 + Math.exp(-steepness * (raw - midpoint)))
}

function steepnessFor(queryTerms) {
    if (queryTerms <= 3) return 0.7
    if (queryTerms <= 6) return 0.6
    return 0.5
}

function recencyFactor(createdAt, now) {
    if (!createdAt) return 0.5
    const t = Date.parse(createdAt)
    if (!isFinite(t)) return 0.5
    const days = Math.max(0, (now - t) / 86400000)
    return 1 / (1 + days / RECENCY_HALF_LIFE_DAYS)
}

// history: 按时间正序的消息数组 [{ role, content, created_at }]
function recall(history, query, limit) {
    const q = grams(query)
    if (q.length === 0 || !history || history.length === 0) return []
    const qset = {}
    for (let i = 0; i < q.length; i++) qset[q[i]] = (qset[q[i]] || 0) + 1

    const qEntities = entities(query)
    const eset = {}
    for (let i = 0; i < qEntities.length; i++) eset[qEntities[i]] = true

    // 只把用户消息当候选文档；TA 的回复不参与打分，也不作为事实来源。
    const docs = []
    for (let i = 0; i < history.length; i++) {
        const item = history[i]
        if (!item || item.role !== 'user' || !item.content) continue
        const g = grams(item.content)
        const set = {}
        for (let j = 0; j < g.length; j++) set[g[j]] = (set[g[j]] || 0) + 1
        docs.push({ index: i, item: item, terms: g, set: set, len: g.length })
    }
    if (docs.length === 0) return []

    // IDF：罕见词权重高，常见词权重低，避免高频停用词主导结果。
    const df = {}
    for (let i = 0; i < docs.length; i++) {
        const keys = Object.keys(docs[i].set)
        for (let j = 0; j < keys.length; j++) df[keys[j]] = (df[keys[j]] || 0) + 1
    }
    const total = docs.length
    const avgLen = docs.reduce(function (sum, d) { return sum + d.len }, 0) / total || 1
    const K1 = 1.5
    const B = 0.75

    const now = Date.now()
    const qkeys = Object.keys(qset)
    const rawScores = []

    // 第一遍：算每条候选的 BM25 原始分，取分布用于自适应归一化。
    for (let i = 0; i < docs.length; i++) {
        const doc = docs[i]
        let raw = 0
        for (let j = 0; j < qkeys.length; j++) {
            const term = qkeys[j]
            if (!doc.set[term]) continue
            const tf = doc.set[term]
            const idf = Math.log(1 + (total - df[term] + 0.5) / (df[term] + 0.5))
            const norm = tf * (K1 + 1) / (tf + K1 * (1 - B + B * doc.len / avgLen))
            raw += idf * norm
        }
        rawScores.push(raw)
    }
    let maxRaw = 0
    for (let i = 0; i < rawScores.length; i++) {
        if (rawScores[i] > maxRaw) maxRaw = rawScores[i]
    }
    if (maxRaw <= 0) return []

    // 中点取本轮最高分的 45%：最高分得约 0.65，明显偏低的片段被压下去。
    const midpoint = maxRaw * 0.45
    const steepness = steepnessFor(qkeys.length) / Math.max(maxRaw, 0.5)
    const scored = []

    // 第二遍：融合三路信号。
    for (let i = 0; i < docs.length; i++) {
        const raw = rawScores[i]
        if (raw <= 0) continue
        const doc = docs[i]
        const lexical = sigmoid(raw, midpoint, steepness)

        // 专名命中：在原文里做包含判断，命中数越多加分越高，上限 0.5。
        let ehit = 0
        const lower = String(doc.item.content).toLowerCase()
        for (let j = 0; j < qEntities.length; j++) {
            if (lower.indexOf(qEntities[j]) >= 0) ehit += 1
        }
        const entity = Math.min(ehit * ENTITY_WEIGHT, ENTITY_WEIGHT)

        const recency = recencyFactor(doc.item.created_at, now)

        const combined = (lexical * LEXICAL_WEIGHT + entity + recency * RECENCY_WEIGHT) /
            (LEXICAL_WEIGHT + ENTITY_WEIGHT + RECENCY_WEIGHT)
        if (combined < MIN_SCORE) continue

        scored.push({ score: combined, index: doc.index, item: doc.item })
    }

    scored.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score
        return b.index - a.index
    })

    const picked = []
    const used = {}
    const max = limit || 3
    for (let i = 0; i < scored.length && picked.length < max; i++) {
        const entry = scored[i]
        if (used[entry.index]) continue
        used[entry.index] = true
        const item = entry.item
        const next = history[entry.index + 1]
        // 边界标注：只代表当时说过的话，且 TA 过去的回复不能当作事实依据。
        const when = item.created_at ? '\n时间：' + String(item.created_at).slice(0, 10) : ''
        const text = '【过去的对话片段，只代表当时说过的话】' + when +
            '\n用户：' + String(item.content).slice(0, 400) +
            (next && next.role === 'assistant' && next.content
                ? '\nTA 当时回复（不是事实依据）：' + String(next.content).slice(0, 360)
                : '')
        picked.push(text.slice(0, 700))
    }
    return picked
}

module.exports = { recall }
