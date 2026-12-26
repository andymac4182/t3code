"use strict";

// Adds the notification service extension that opens sealed alerts. Its sources live beside the
// native module that makes the key: modules/t3-sealed-alerts/ios.

const fs = require("fs");
const path = require("path");
const {
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const TARGET_NAME = "T3SealedAlertsExtension";
const SOURCES = [
  "SealedAlertCrypto.swift",
  "SealedAlertHistory.swift",
  "SealedAlertKeys.swift",
  "extension/NotificationService.swift",
];

const plist = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries}
</dict>
</plist>
`;

function withFiles(config, group) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const target = path.join(cfg.modRequest.platformProjectRoot, TARGET_NAME);
      const module = path.join(cfg.modRequest.projectRoot, "modules/t3-sealed-alerts/ios");
      fs.mkdirSync(target, { recursive: true });
      for (const source of SOURCES) {
        fs.copyFileSync(path.join(module, source), path.join(target, path.basename(source)));
      }
      fs.writeFileSync(
        path.join(target, "Info.plist"),
        plist(`  <key>T3SealedAlertsGroup</key>
  <string>${group}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>`),
      );
      fs.writeFileSync(
        path.join(target, `${TARGET_NAME}.entitlements`),
        plist(`  <key>com.apple.security.application-groups</key>
  <array>
    <string>${group}</string>
  </array>`),
      );
      return cfg;
    },
  ]);
}

function withTarget(config, bundleIdentifier) {
  return withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    if (project.pbxTargetByName(TARGET_NAME)) return cfg;
    // node-xcode only adds dependencies to these sections when they already exist.
    const { objects } = project.hash.project;
    objects.PBXTargetDependency ??= {};
    objects.PBXContainerItemProxy ??= {};
    const target = project.addTarget(TARGET_NAME, "app_extension", TARGET_NAME, bundleIdentifier);
    const files = SOURCES.map((source) => path.basename(source));
    const group = project.addPbxGroup(
      [...files, `${TARGET_NAME}.entitlements`],
      TARGET_NAME,
      TARGET_NAME,
    );
    project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
    project.addBuildPhase(
      files,
      "PBXSourcesBuildPhase",
      "Sources",
      target.uuid,
      "app_extension",
      '""',
    );
    project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
    const configurations = objects.XCBuildConfiguration;
    const list = objects.XCConfigurationList[target.pbxNativeTarget.buildConfigurationList];
    for (const { value } of list.buildConfigurations) {
      Object.assign(configurations[value].buildSettings, {
        APPLICATION_EXTENSION_API_ONLY: "YES",
        CODE_SIGN_ENTITLEMENTS: `"${TARGET_NAME}/${TARGET_NAME}.entitlements"`,
        // An extension must carry its app's version.
        CURRENT_PROJECT_VERSION: `"${cfg.ios?.buildNumber ?? "1"}"`,
        GENERATE_INFOPLIST_FILE: "YES",
        INFOPLIST_FILE: `"${TARGET_NAME}/Info.plist"`,
        INFOPLIST_KEY_CFBundleDisplayName: `"${cfg.name}"`,
        IPHONEOS_DEPLOYMENT_TARGET: "18.0",
        MARKETING_VERSION: `"${cfg.version ?? "1.0"}"`,
        PRODUCT_BUNDLE_IDENTIFIER: `"${bundleIdentifier}"`,
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: '"1,2"',
        ...(cfg.ios?.appleTeamId ? { DEVELOPMENT_TEAM: cfg.ios.appleTeamId } : {}),
      });
    }
    return cfg;
  });
}

/** EAS signs each extension it is told about. */
function withEasExtension(config, bundleIdentifier, group) {
  const eas = config.extra?.eas;
  const experimental = eas?.build?.experimental;
  const extensions = experimental?.ios?.appExtensions ?? [];
  if (extensions.some((extension) => extension.targetName === TARGET_NAME)) return config;
  const entitlements = { "com.apple.security.application-groups": [group] };
  config.extra = {
    ...config.extra,
    eas: {
      ...eas,
      build: {
        ...eas?.build,
        experimental: {
          ...experimental,
          ios: {
            ...experimental?.ios,
            appExtensions: [
              ...extensions,
              { targetName: TARGET_NAME, bundleIdentifier, entitlements },
            ],
          },
        },
      },
    },
  };
  return config;
}

module.exports = function withSealedAlertsExtension(config, { bundleIdentifier, group }) {
  let next = withInfoPlist(config, (cfg) => {
    cfg.modResults.T3SealedAlertsGroup = group;
    return cfg;
  });
  next = withEntitlementsPlist(next, (cfg) => {
    const key = "com.apple.security.application-groups";
    cfg.modResults[key] = [...new Set([...(cfg.modResults[key] ?? []), group])];
    return cfg;
  });
  return withEasExtension(
    withTarget(withFiles(next, group), bundleIdentifier),
    bundleIdentifier,
    group,
  );
};
