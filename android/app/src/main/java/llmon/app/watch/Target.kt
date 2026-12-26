package llmon.app.watch

import android.content.Intent

/** 点通知要去的地方。只有机器时去它的看板，有实例时去详情，gpu 为真时去显卡页。 */
data class Target(val machineId: String, val instanceId: String? = null, val gpu: Boolean = false)

fun Intent.putTarget(to: Target): Intent = putExtra("machine", to.machineId).putExtra("instance", to.instanceId).putExtra("gpu", to.gpu)

fun Intent.target(): Target? = getStringExtra("machine")?.let { Target(it, getStringExtra("instance"), getBooleanExtra("gpu", false)) }
