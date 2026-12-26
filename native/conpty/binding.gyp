{
  'targets': [
    {
      'target_name': 'conpty',
      'dependencies': ['<!(node -p "require(\'node-addon-api\').targets"):node_addon_api_except'],
      'include_dirs': ['../../node_modules/node-pty/src/win'],
      'sources': ['generated/conpty.cc', '../../node_modules/node-pty/src/win/path_util.cc'],
      'libraries': ['-lshlwapi'],
      'msvs_settings': {
        'VCCLCompilerTool': {
          'AdditionalOptions': ['/guard:cf', '/sdl', '/W3', '/w34244', '/w34267', '/ZH:SHA_256'],
        },
        'VCLinkerTool': {
          'AdditionalOptions': ['/DYNAMICBASE', '/guard:cf'],
        },
      },
    },
  ],
}
