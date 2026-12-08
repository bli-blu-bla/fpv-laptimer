// @ts-check
// The audio files for the announcements: listen, and see which profiles use them.

import { PlayIcon, WaveformIcon } from '@phosphor-icons/react'
import { playClip, unblock } from '../announcer.js'

/** @param {{clips: import('../types').Clip[], profiles: import('../types').Profile[]}} props */
export default function AudioLibrary({ clips }) {
  return (
    <div className="panel">
      <div className="panel-head">
        <WaveformIcon size={18} /> Audiodateien
      </div>
      <div className="toggle-list">
        {clips.map((c) => (
          <div key={c.name} className="row-field">
            <span className="text">
              <span>[{c.name}]</span>
            </span>
            <button
              className="btn btn-ghost btn-icon"
              title="Anhören"
              onClick={() => {
                unblock()
                playClip(c.name)
              }}
            >
              <PlayIcon size={18} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
