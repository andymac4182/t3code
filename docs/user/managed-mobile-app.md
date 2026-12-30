# Managed mobile app

An organization can configure the T3 Code app for iOS and Android through its mobile device management (MDM), such as Intune or Jamf. It is the same app that everyone installs from the store. Install it through your MDM, so that the MDM can send it settings.

To restrict what a computer running T3 Code allows, use a [managed policy](./managed-policy.md).

## Settings

| Key                | Type    | What it does                                                                                                                                                   |
| ------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization`     | text    | Your organization's name, shown in the app. Required when you use any other setting.                                                                           |
| `supportUrl`       | text    | An `https` address where people can get help. Shown in **Settings → About**.                                                                                   |
| `connectServerUrl` | text    | The `https` address of your own T3 Connect server, without a path. The app then uses no other T3 Connect server.                                               |
| `allowPairing`     | boolean | `false` leaves T3 Connect as the only way to reach a machine. Machines that were paired directly stay in the list but stop connecting. Default: `true`.        |
| `enrollmentToken`  | text    | A one-time token from your T3 Connect server, different for each phone. Needs `connectServerUrl`. See [Allow only managed phones](#allow-only-managed-phones). |

Setting names are case-sensitive. Do not send passwords or other lasting secrets.

## iOS and iPadOS

Add an app configuration for the app with these values:

```xml
<dict>
  <key>organization</key>
  <string>Example Corp</string>
  <key>supportUrl</key>
  <string>https://it.example.com/t3</string>
  <key>connectServerUrl</key>
  <string>https://t3.example.com</string>
  <key>allowPairing</key>
  <false/>
</dict>
```

## Android

In managed Google Play, open the app's managed configuration. Your console lists the settings by name: **Organization**, **Support address**, **T3 Connect server**, **Allow direct pairing** and **Device token**.

If you manage devices through the Android Management API, put the same names in the app's `managedConfiguration`:

```json
{
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/t3",
  "connectServerUrl": "https://t3.example.com",
  "allowPairing": false
}
```

## Check it before you roll it out

1. Send the settings to one test phone.
2. Open T3 Code, or close and reopen it if it was running.
3. Open **Settings → About**. It names your organization and lists the server, whether direct pairing is allowed, whether a device token arrived, and any setting name the app does not know.

If a setting cannot be used, for example an address without `https`, the app **connects to nothing** and names the setting. This way a typing mistake never turns a restriction off. Correct the setting in your MDM; the app applies the change the next time someone returns to it.

## Allow only managed phones

The settings above configure a phone but do not keep other phones out: anyone with an account could still sign in from their own phone. To prevent that, turn on managed devices on your T3 Connect server and give every phone its own `enrollmentToken`. The app shows the token to the server once, when someone signs in, and the server remembers that phone.

| The app says that                 | What to do                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| this device is not authorized     | Send the phone a token.                                                                      |
| the device token is not valid     | Send the newest token issued for this phone.                                                 |
| the device token has expired      | Issue another.                                                                               |
| the device token was already used | The app was installed again or moved to another phone. If the phone is yours, issue another. |

Your MDM has to be able to send a different value to each phone. In Jamf Pro, store each phone's token in a mobile device extension attribute and use its variable as the value, with the number Jamf gives it:

```xml
<key>enrollmentToken</key>
<string>$EXTENSIONATTRIBUTE_1</string>
```

Microsoft Intune can only fill in values it already knows, such as the serial number, so there you need a separate app configuration for each phone. Do not use a serial number as the token: it is not secret.

A phone that was paired with a machine directly does not go through your server. `allowPairing` set to `false` stops that in the managed app only. For other phones, revoke their access on the machine in **Settings → Sharing & access**.
