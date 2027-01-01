package llmon.app.ui.board

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import llmon.app.core.METRIC_PRESETS
import llmon.app.core.MetricGroup
import llmon.app.core.MetricId
import llmon.app.ui.Action
import llmon.app.ui.k
import llmon.app.ui.parts.BottomSheet
import llmon.app.ui.parts.CheckRow
import llmon.app.ui.parts.Pill
import llmon.app.ui.theme.LocalColors
import llmon.app.ui.theme.lineType

@Composable
internal fun MetricSheet(open: Boolean, picked: List<MetricId>, onDismiss: () -> Unit, send: (Action) -> Unit) {
    val c = LocalColors.current
    BottomSheet(open, "选择指标", onDismiss, trailing = {
        BasicText("已选 ${picked.size} / ${MetricId.entries.size}", Modifier.k("metrics.current"),
            style = lineType(13, 20, color = c.soft))
    }) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            METRIC_PRESETS.forEachIndexed { i, preset ->
                val active = picked.size == preset.metrics.size && picked.containsAll(preset.metrics)
                Pill(preset.label, main = active, onClick = { send(Action.SetMetrics(preset.metrics)) },
                    modifier = Modifier.k("metrics.preset.$i").semantics { selected = active }, survivesClick = true)
            }
        }
        MetricGroup.entries.forEachIndexed { g, group ->
            BasicText(group.label, Modifier.padding(top = 12.dp).k("metrics.group.$g"), style = lineType(13, 20, 500, c.soft))
            val options = MetricId.entries.filter { it.group == group }
            options.chunked(2).forEachIndexed { row, pair ->
                Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp)) {
                    pair.forEachIndexed { col, metric ->
                        val on = metric in picked
                        CheckRow(metric.label, on, {
                            val next = if (on) picked - metric else MetricId.entries.filter { it == metric || it in picked }
                            send(Action.SetMetrics(next))
                        }, tag = "metrics.opt.$g.${row * 2 + col}", modifier = Modifier.weight(1f))
                    }
                    if (pair.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }
    }
}
