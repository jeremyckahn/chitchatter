import { communityRoomNames } from './communityRooms'

describe('communityRoomNames', () => {
  test('includes the ai room', () => {
    expect(communityRoomNames).toContain('ai')
  })

  test('has no duplicate rooms', () => {
    expect(new Set(communityRoomNames).size).toBe(communityRoomNames.length)
  })

  test('is sorted alphabetically', () => {
    expect([...communityRoomNames]).toEqual([...communityRoomNames].sort())
  })
})
