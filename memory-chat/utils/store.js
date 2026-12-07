// 数据层：所有读写都走云端数据库；owner_id 由服务端 DEFAULT auth.uid() 与 RLS 决定，前端不传。
const { cloud } = require('./cloud')

function db() {
    return cloud.database
}

async function listConversations() {
    return db()
        .from('conversations')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(100)
}

async function createConversation(conversationId, title) {
    return db()
        .from('conversations')
        .insert({ conversation_id: conversationId, title: title || '新对话' })
        .select()
}

async function updateConversation(id, patch) {
    return db().from('conversations').update(patch).eq('id', id).select()
}

async function removeConversation(id, conversationId) {
    const cleared = await db()
        .from('messages')
        .delete()
        .eq('conversation_id', conversationId)
        .select('id')
    if (cleared && cleared.error) return cleared
    return db().from('conversations').delete().eq('id', id).select('id')
}

// 分页取消息：按 id 倒序取最新一页，页面再反转为时间正序。
// cursor 为空 = 取最新 limit 条；cursor 为某个 id = 取 id 小于它的更早 limit 条（向上翻历史）。
// 用 id（BIGINT 自增）而非 created_at 做游标，避免同一时间戳导致的重复/漏行。
async function listMessagesPage(conversationId, cursor, limit) {
    let query = db()
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
    if (cursor !== null && cursor !== undefined && cursor !== '') {
        query = query.lt('id', cursor)
    }
    return query
        .order('id', { ascending: false })
        .limit(limit || 30)
}

// 保留旧接口（完整取一次），供语音页等拼接上下文的场景使用。
// 只取文本列：图片消息的 base64 存在 image_data，绝不进模型上下文，也避免无谓的流量。
async function listMessages(conversationId) {
    return db()
        .from('messages')
        .select('id, role, content, created_at')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true })
        .limit(200)
}

async function addMessage(conversationId, role, content) {
    return db()
        .from('messages')
        .insert({ conversation_id: conversationId, role: role, content: content })
        .select()
}

// 图片消息：WorkBuddy 小程序 SDK 不支持二进制上传，图片压缩后以 base64 文本存 image_data。
// content 留空，避免把 base64 灌进召回语料和模型上下文；列表仍可正常显示与时间排序。
async function addImageMessage(conversationId, imageData, imageName) {
    return db()
        .from('messages')
        .insert({
            conversation_id: conversationId,
            role: 'user',
            content: '',
            message_type: 'image',
            image_data: imageData,
            image_name: imageName || '',
        })
        .select()
}

async function removeMessage(id) {
    return db().from('messages').delete().eq('id', id).select('id')
}

// 跨会话取最近消息，用于按当前话题召回旧对话（RLS 保证只返回本人的行）。
async function listRecentMessages(limit) {
    return db()
        .from('messages')
        .select('conversation_id, role, content, created_at')
        .order('created_at', { ascending: false })
        .limit(limit || 300)
}

async function listMemories() {
    return db()
        .from('memories')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(200)
}

async function addMemory(content, category, sourceConversationId) {
    return db()
        .from('memories')
        .insert({
            content: content,
            category: category,
            source_conversation_id: sourceConversationId || null,
        })
        .select()
}

async function updateMemory(id, content) {
    return db().from('memories').update({ content: content }).eq('id', id).select()
}

async function removeMemory(id) {
    return db().from('memories').delete().eq('id', id).select('id')
}

// —— 用户注册资料（年龄、性别等） ———————————————————————————
// 表 profiles：id / owner_id(DEFAULT auth.uid()) / age int / gender text / created_at / updated_at。
// 一个用户一行；读取取最新一行，写入用 upsert（先查再 insert/update），无需前端传 owner_id。

async function getProfile() {
    return db()
        .from('profiles')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(1)
}

async function saveProfile(age, gender, hobbies) {
    const existing = await getProfile()
    if (existing && existing.error) return existing
    const row = {
        age: age,
        gender: gender,
        // hobbies 以 JSON 字符串存单列，避免再加表；旧数据该列为 null。
        hobbies: JSON.stringify(Array.isArray(hobbies) ? hobbies : []),
        updated_at: new Date().toISOString(),
    }
    const rows = existing && existing.data ? existing.data : []
    if (rows.length > 0) {
        return db().from('profiles').update(row).eq('id', rows[0].id).select()
    }
    return db().from('profiles').insert(row).select()
}

// 按手机号在本机记住资料，用于同一手机号再次登录时自动带出、不重复输入。
// 只存非敏感的资料字段，不存验证码；云端 profiles 才是权威数据源。
const PROFILE_CACHE_KEY = 'ta_profile_by_phone'
function readProfileCache() {
    try {
        const raw = wx.getStorageSync(PROFILE_CACHE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        return parsed && typeof parsed === 'object' ? parsed : {}
    } catch (error) {
        return {}
    }
}
function getProfileCacheFor(phone) {
    const all = readProfileCache()
    const item = all[String(phone || '')]
    if (!item || typeof item.age !== 'number' || typeof item.gender !== 'string') return null
    return {
        age: item.age,
        gender: item.gender,
        hobbies: Array.isArray(item.hobbies) ? item.hobbies : [],
    }
}
function saveProfileCacheFor(phone, age, gender, hobbies) {
    if (!phone) return false
    try {
        const all = readProfileCache()
        all[String(phone)] = {
            age: age,
            gender: gender,
            hobbies: Array.isArray(hobbies) ? hobbies : [],
            updatedAt: Date.now(),
        }
        wx.setStorageSync(PROFILE_CACHE_KEY, JSON.stringify(all))
        return true
    } catch (error) {
        return false
    }
}

module.exports = {
    getProfile,
    saveProfile,
    getProfileCacheFor,
    saveProfileCacheFor,
    listConversations,
    createConversation,
    updateConversation,
    removeConversation,
    listMessages,
    listMessagesPage,
    addMessage,
    addImageMessage,
    removeMessage,
    listRecentMessages,
    listMemories,
    addMemory,
    updateMemory,
    removeMemory,
}
