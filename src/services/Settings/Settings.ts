import { saveAs } from 'file-saver'

import { UserSettings } from 'core/models/settings'
import {
  ImportedUserSettings,
  parseExportedProfile,
  toExportedUserSettings,
} from 'core/settings/serialization'

class InvalidFileError extends Error {
  override message = 'InvalidFileError: File could not be imported'
}

export class SettingsService {
  /**
   * Saves the user's preferences to a file. The identity keys are left out:
   * the private key is non-extractable, so it cannot be written anywhere.
   */
  exportSettings = async (userSettings: UserSettings) => {
    const blob = new Blob(
      [JSON.stringify(toExportedUserSettings(userSettings))],
      { type: 'application/json;charset=utf-8' }
    )

    saveAs(blob, `chitchatter-profile-${userSettings.userId}.json`)
  }

  /**
   * Reads a profile file. Merge the result over the current settings: a
   * profile exported by this version carries preferences only, so the user
   * keeps the identity this browser already has.
   */
  importSettings = async (file: File) => {
    const fileReader = new FileReader()

    const promise = new Promise<ImportedUserSettings>((resolve, reject) => {
      fileReader.addEventListener('loadend', async evt => {
        try {
          const fileReaderResult = evt.target?.result

          if (typeof fileReaderResult !== 'string') {
            throw new Error()
          }

          const importedUserSettings = await parseExportedProfile(
            JSON.parse(fileReaderResult)
          )

          if (importedUserSettings === null) {
            throw new Error()
          }

          resolve(importedUserSettings)
        } catch (_e) {
          const err = new InvalidFileError()

          console.error(err)
          reject(err)
        }
      })

      fileReader.readAsText(file.slice())
    })

    return promise
  }
}

export const settings = new SettingsService()
