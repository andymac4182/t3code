package expo.modules.t3managedconfig

import android.content.Context
import android.content.RestrictionsManager
import android.os.Bundle
import android.os.UserManager
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 36], manifest = Config.NONE)
class ManagedConfigTest {
  @Test
  fun readsWhatTheConsoleSetAndKeepsAnUnusableValueVisible() {
    val context: Context = RuntimeEnvironment.getApplication()
    val manager = context.getSystemService(RestrictionsManager::class.java)
    assertEquals(emptyMap<String, Any>(), readManagedConfig(context))

    shadowOf(manager).setApplicationRestrictions(
      Bundle().apply {
        putString("organization", "Example Corp")
        putBoolean("allowPairing", false)
        putBundle("connectServerUrl", Bundle())
        putBoolean(UserManager.KEY_RESTRICTIONS_PENDING, true)
      }
    )

    assertEquals(
      mapOf(
        "organization" to "Example Corp",
        "allowPairing" to false,
        "connectServerUrl" to emptyList<String>()
      ),
      readManagedConfig(context)
    )
  }
}
