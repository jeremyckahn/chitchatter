const BASE_URL = import.meta.env.BASE_URL ?? ''

export const soundOptions = [
  { label: 'New Message', value: `${BASE_URL}sounds/new-message.aac` },
  { label: 'Chime', value: `${BASE_URL}sounds/chime.mp3` },
  { label: 'Beep', value: `${BASE_URL}sounds/beep.mp3` },
]

export const DEFAULT_SOUND =
  soundOptions.find(sound => sound.label === 'New Message')?.value ||
  `${BASE_URL}sounds/new-message.aac`

const getSoundFileName = (soundUrl: string): string =>
  soundUrl.slice(soundUrl.lastIndexOf('/') + 1)

/**
 * Maps a saved sound to the URL this instance serves it from.
 *
 * A sound is saved as a URL that includes the base path of the instance that
 * saved it (`/sounds/…` or `/chitchatter/sounds/…`), so persisted settings and
 * imported profiles can name a URL this instance does not serve. Such a sound
 * is matched by file name; one this build does not have becomes
 * {@link DEFAULT_SOUND}.
 *
 * Takes `unknown` because neither storage nor a profile import validates this
 * field.
 */
export const resolveSelectedSound = (selectedSound: unknown): string => {
  if (typeof selectedSound !== 'string') return DEFAULT_SOUND

  const fileName = getSoundFileName(selectedSound)
  const matchingOption = soundOptions.find(
    ({ value }) => getSoundFileName(value) === fileName
  )

  return matchingOption?.value ?? DEFAULT_SOUND
}
