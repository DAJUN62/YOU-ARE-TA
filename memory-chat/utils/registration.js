// 注册信息校验：年龄、性别。全部为纯函数，返回 { ok, value?, error? }，不抛异常。
// 配置来自 registration-config.js，阈值/选项改那里即可。

const { AGE, GENDERS } = require('./registration-config')

function genderValues() {
    return GENDERS.map(function (g) { return g.value })
}

// 年龄输入可能是字符串（来自 input）或数字。要求：非空、纯整数、在 [min,max] 范围内。
function validateAge(input) {
    if (input === null || input === undefined || String(input).trim() === '') {
        return { ok: false, error: '请填写年龄' }
    }
    const raw = String(input).trim()
    // 必须是十进制整数文本，拒绝 "18.5" / "1e2" / "+18" / " 18 "（空白已 trim）
    if (!/^\d+$/.test(raw)) {
        return { ok: false, error: '年龄需要是整数，例如 28' }
    }
    const age = Number(raw)
    if (!isFinite(age) || Math.floor(age) !== age) {
        return { ok: false, error: '年龄需要是整数，例如 28' }
    }
    if (age < AGE.min || age > AGE.max) {
        return { ok: false, error: '年龄需在 ' + AGE.min + ' 到 ' + AGE.max + ' 岁之间' }
    }
    return { ok: true, value: age }
}

// 性别：必须是配置选项里的 value 之一。空值单独提示。
function validateGender(input) {
    if (input === null || input === undefined || String(input).trim() === '') {
        return { ok: false, error: '请选择性别' }
    }
    const value = String(input).trim()
    if (genderValues().indexOf(value) < 0) {
        return { ok: false, error: '请选择有效的性别选项' }
    }
    return { ok: true, value: value }
}

// 一次性校验整个注册附加资料。errors 是 { age, gender } 字段到提示的映射。
function validateProfile(input) {
    const source = input || {}
    const ageResult = validateAge(source.age)
    const genderResult = validateGender(source.gender)
    const errors = {}
    if (!ageResult.ok) errors.age = ageResult.error
    if (!genderResult.ok) errors.gender = genderResult.error
    return {
        ok: ageResult.ok && genderResult.ok,
        value: {
            age: ageResult.ok ? ageResult.value : null,
            gender: genderResult.ok ? genderResult.value : null,
        },
        errors: errors,
    }
}

module.exports = { validateAge, validateGender, validateProfile, genderValues }
