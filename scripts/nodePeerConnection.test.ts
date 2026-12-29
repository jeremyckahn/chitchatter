import { afterEach, describe, expect, test } from 'vitest'

import { NodePeerConnection } from './nodePeerConnection.ts'

describe('NodePeerConnection', () => {
  const connections: NodePeerConnection[] = []

  const createConnection = (config?: RTCConfiguration): NodePeerConnection => {
    const connection = new NodePeerConnection(config)

    connections.push(connection)

    return connection
  }

  afterEach(() => {
    connections.splice(0).forEach(connection => connection.close())
  })

  test('has null descriptions before negotiating', () => {
    const connection = createConnection()

    expect(connection.localDescription).toBeNull()
    expect(connection.remoteDescription).toBeNull()
  })

  test('does not start negotiating when a data channel is created', () => {
    const connection = createConnection()

    connection.createDataChannel('data')

    expect(connection.signalingState).toBe('stable')
    expect(connection.localDescription).toBeNull()
  })

  test('connects two peers using argument-free setLocalDescription calls', async () => {
    const offerer = createConnection()
    const answerer = createConnection()

    offerer.onicecandidate = ({ candidate }) => {
      void answerer.addIceCandidate(candidate)
    }
    answerer.onicecandidate = ({ candidate }) => {
      void offerer.addIceCandidate(candidate)
    }

    const received = new Promise(resolve => {
      answerer.ondatachannel = ({ channel }) => {
        channel.onmessage = ({ data }) => resolve(data)
      }
    })

    const channel = offerer.createDataChannel('data')

    channel.onopen = () => channel.send('hello')

    await offerer.setLocalDescription()
    const offer = offerer.localDescription

    expect(offer?.type).toBe('offer')

    await answerer.setRemoteDescription({ type: 'offer', sdp: offer?.sdp })
    expect(answerer.signalingState).toBe('have-remote-offer')

    await answerer.setLocalDescription()
    const answer = answerer.localDescription

    expect(answer?.type).toBe('answer')

    await offerer.setRemoteDescription({ type: 'answer', sdp: answer?.sdp })

    await expect(received).resolves.toBe('hello')
  })

  test('accepts TURN servers whose credentials need escaping', () => {
    expect(() =>
      createConnection({
        iceServers: [
          { urls: 'stun:stun.example.com:3478' },
          {
            urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
            username: 'user:name',
            credential: 'p@ss/word',
          },
        ],
      })
    ).not.toThrow()
  })
})
