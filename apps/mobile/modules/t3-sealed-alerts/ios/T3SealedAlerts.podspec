Pod::Spec.new do |s|
  s.name           = 'T3SealedAlerts'
  s.version        = '1.0.0'
  s.summary        = 'Keys for alerts that only this phone can read.'
  s.description    = 'Holds the key that agents encrypt alerts for, shared with the notification extension.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = {
    :ios => '18.0',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  # plugins/withSealedAlertsExtension.cjs builds extension/ into its own target.
  s.source_files = '*.swift'
end
