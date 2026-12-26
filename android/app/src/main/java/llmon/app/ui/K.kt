package llmon.app.ui

import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag

fun Modifier.k(name: String): Modifier = testTag(name)
