package llmon.app

import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.theme.Colors
import llmon.app.ui.theme.named
import org.junit.Assert.*
import org.junit.Test

class ScenesTest {
    @Test fun palette() {
        val theme = index.getValue("theme").jsonObject
        for ((token, pair) in theme) for ((i, palette) in listOf(Colors.light, Colors.dark).withIndex()) {
            assertEquals("$token $i", css(pair.jsonArray[i].jsonPrimitive.content), palette.named(token))
        }
    }

    @Test fun scenes() {
        val all = index.getValue("scenes").jsonArray.associate {
            val id = it.jsonPrimitive.content
            id to loadScene(resource("scenes/$id"))
        }
        assertEquals(49, all.size)
        val daily = all.getValue("daily").first.machine!!
        assertEquals(19L shl 30, daily.gpus.single().usedBytes)
        assertEquals(8L shl 30, daily.instances.first().vramBytes)
        assertNull(all.getValue("unknown").first.machine!!.instances.first().processing)
        assertNull(all.getValue("crowd").first.machine!!.gpus.first().parts)
        assertEquals(Trouble.OTHER_MACHINE, all.getValue("wrong").first.machine!!.trouble)
        assertEquals(Sub.NoticePage, all.getValue("notes").second.sub)
        assertEquals(Scope.READ, all.getValue("readonly").first.binding!!.scope)
        assertFalse(all.getValue("upnew").first.update.seen)
        assertEquals(4L shl 20, all.getValue("upload").first.update.gotBytes)
    }
}
