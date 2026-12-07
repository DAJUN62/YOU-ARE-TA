const { cloud } = require('./utils/cloud')

App({
    globalData: {
        appName: 'TA',
    },

    ensureSession() {
        if (!this.sessionPromise) {
            this.sessionPromise = cloud.auth.getSession()
        }
        return this.sessionPromise
    },

    resetSession() {
        this.sessionPromise = null
    },
})
