package llmon.app.core

sealed interface Failure {
    data object Offline : Failure
    data object NoAddress : Failure
    data object Timeout : Failure
    data object Closed : Failure
    data object UntrustedCertificate : Failure
    data object WrongMachine : Failure
    data object UnsupportedApi : Failure
    data class NoEncryption(val bound: Boolean) : Failure
    data class Unverified(val bound: Boolean) : Failure {
        val bindingMessage = "无法确认这台推理机器，请检查地址和管理密钥"
    }
    data class Http(val status: Int, val code: String) : Failure
}

fun troubleOf(failure: Failure): Trouble = when (failure) {
    Failure.Offline, Failure.NoAddress -> Trouble.AWAY
    Failure.Timeout, Failure.Closed, Failure.UntrustedCertificate -> Trouble.UNREACHABLE
    Failure.WrongMachine -> Trouble.OTHER_MACHINE
    Failure.UnsupportedApi -> Trouble.OLD
    is Failure.NoEncryption -> if (failure.bound) Trouble.UNREACHABLE else Trouble.OLD
    // 首次绑定的提示在核对画面显示，不把它当成已绑定机器的故障。
    is Failure.Unverified -> if (failure.bound) Trouble.OTHER_MACHINE else Trouble.NONE
    is Failure.Http -> when {
        failure.status == 429 || failure.status == 503 -> Trouble.NONE
        failure.code == "domain_not_allowed" || failure.code == "wrong_host" -> Trouble.DOMAIN
        failure.status == 401 -> Trouble.KEY
        failure.status == 404 -> Trouble.OLD
        else -> Trouble.NONE
    }
}
