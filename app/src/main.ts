import {appContext} from 'rapp'
import {engine} from './engine'
import {GlassesScene} from './GlassesScene'
import {PhoneScene} from './PhoneScene'

export async function main(argv: string[]) {
  await engine.start()
  await Promise.all([
    appContext.runScene(GlassesScene),
    appContext.runScene(PhoneScene, {on: 'phone'}),
  ])
}
