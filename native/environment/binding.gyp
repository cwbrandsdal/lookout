{
  'targets': [
    {
      'target_name': 'lookout_environment',
      'sources': ['registry.cpp'],
      'defines': [
        'NAPI_VERSION=8',
      ],
      'conditions': [
        ['OS=="win"', {
          'defines!': [
            '_HAS_EXCEPTIONS=0',
          ],
          'defines': [
            'UNICODE',
            '_UNICODE',
            'WIN32_LEAN_AND_MEAN',
            'NOMINMAX',
          ],
          'libraries': [
            '-ladvapi32',
          ],
          'msvs_settings': {
            'VCCLCompilerTool': {
              'ExceptionHandling': 1,
              'WarningLevel': 4,
              'AdditionalOptions': [
                '/guard:cf',
                '/sdl',
                '/ZH:SHA_256',
              ],
            },
            'VCLinkerTool': {
              'AdditionalOptions': [
                '/DYNAMICBASE',
                '/guard:cf',
              ],
            },
          },
        }],
      ],
    },
  ],
}
