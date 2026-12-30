Pod::Spec.new do |s|
  s.name = 'T3ManagedConfig'
  s.version = '1.0.0'
  s.summary = 'Managed app configuration for T3 Code mobile.'
  s.description = 'Reads the settings an organization sends to the app through device management.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
