package expo.modules.t3managedconfig

import android.content.Context
import android.content.RestrictionsManager
import android.os.Bundle
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3ManagedConfigModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3ManagedConfig")
    Function("read") {
      val context = appContext.reactContext ?: return@Function emptyMap<String, Any>()
      readManagedConfig(context)
    }
  }
}

internal fun readManagedConfig(context: Context): Map<String, Any> {
  val restrictions = context.getSystemService(RestrictionsManager::class.java)
    ?.applicationRestrictions ?: return emptyMap()
  // Set while a console has assigned settings that have not reached the device yet.
  return restrictions.keySet()
    .filter { it != android.os.UserManager.KEY_RESTRICTIONS_PENDING }
    .mapNotNull { key -> restrictions.scalar(key)?.let { key to it } }
    .toMap()
}

/** Settings are flat. Another type becomes an empty list, which the app reports as invalid. */
@Suppress("DEPRECATION")
private fun Bundle.scalar(key: String): Any? = when (val value = get(key)) {
  null -> null
  is String, is Boolean -> value
  is Number -> value.toDouble()
  else -> emptyList<String>()
}
