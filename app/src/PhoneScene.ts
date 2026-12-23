// Phone page: choose where to go, marks (cameras, police, sections), saved places, demo drive.

import {Button, Column, Dimension, ForEach, Row, Scroll, Space, Text, TextField, Toast, UIScene, phoneShell, state, type Size, type State, type UI} from 'rapp'
import {type CameraKind, type Place} from './api'
import {describe, engine} from './engine'
import {formatDistance} from './geo'

const MUTED = 0xa0a0a0

export class PhoneScene extends UIScene {
  private readonly width = state(360)
  private readonly query = state('')
  private readonly placeName = state('')

  protected override onResize(size: Size): void {
    super.onResize(size)
    this.width.set(Math.max(280, size.width - 32))
  }

  protected override buildContent(): UI {
    void phoneShell.setPage('Навигатор', false)
    const w = this.width
    return Scroll({}, [
      Column({}, [
        Text({str: engine.status}).style({width: w, fontSize: 14, textColor: MUTED}),
        Space(6),
        Text({str: engine.routeSummary}).design({typography: 'h3'}).style({width: w}),
        Space(10),
        Button({label: 'Стоп маршрут'}).design({kind: 'secondary'}).style({width: w})
          .onClick(() => engine.finishRoute()),
        Space(12),

        Text({str: 'Отметить здесь'}).design({typography: 'h3'}),
        Space(4),
        Text({str: 'Или на очках: нажми OK и скажи «камера 60», «полиция», «начало участка 60».', maxLines: 3})
          .style({width: w, fontSize: 13, textColor: MUTED}),
        Space(6),
        this.markRow(w, ['speed', '📷 Камера'], ['police', '👮 Полиция']),
        Space(6),
        this.markRow(w, ['redlight', '🚦 На красный'], ['bus', '🚌 Автобусная']),
        Space(6),
        this.markRow(w, ['avg_start', '⏱ Начало участка'], ['avg_end', '🏁 Конец участка']),
        Space(4),
        Text({str: engine.camerasInfo, maxLines: 3}).style({width: w, fontSize: 12, textColor: MUTED}),
        Space(16),

        Text({str: 'Куда едем'}).design({typography: 'h3'}),
        Space(6),
        TextField({bind: this.query, placeholder: 'Адрес или место', imeAction: 'search'}).design({}).style({width: w}),
        Space(6),
        Button({label: 'Найти'}).design({kind: 'secondary'}).style({width: w})
          .onClick(() => {
            const q = this.query.get().trim()
            if (q) this.run(async () => { await engine.search(q); return '' })
          }),
        Space(6),
        Column({}, [
          ForEach(engine.results, (p: Place) => {
            Button({label: `${p.name}${p.dist !== undefined ? ' · ' + formatDistance(p.dist) : ''}`})
              .design({kind: 'secondary'}).style({width: w})
              .onClick(() => this.go(p))
            Text({str: p.address ?? ''}).style({width: w, fontSize: 12, textColor: MUTED})
            Space(6)
          }),
        ]),
        Space(16),

        Text({str: 'Мои места'}).design({typography: 'h3'}),
        Space(6),
        Column({}, [
          ForEach(engine.places, (p: Place) => {
            Row({}, [
              Button({label: p.name}).design({kind: 'primary'}).style({width: Dimension.percent(0.74)})
                .onClick(() => this.go(p)),
              Space(8),
              Button({label: '✕'}).design({kind: 'secondary'}).style({width: Dimension.percent(0.22)})
                .onClick(() => this.run(async () => { await engine.removePlace(p.name); return 'удалено' })),
            ]).style({width: w})
            Space(6)
          }),
        ]),
        TextField({bind: this.placeName, placeholder: 'Название: Дом, Офис…'}).design({}).style({width: w}),
        Space(6),
        Button({label: 'Сохранить, где я сейчас'}).design({kind: 'secondary'}).style({width: w})
          .onClick(() => {
            const name = this.placeName.get().trim()
            if (!name) return Toast.show('Сначала введи название')
            this.run(async () => { await engine.saveHere(name); this.placeName.set(''); return 'сохранено' })
          }),
        Space(16),

        Text({str: 'Проверка без машины'}).design({typography: 'h3'}),
        Space(4),
        Text({str: 'Выбери место выше, потом «Демо-поездка»: приложение само поедет по маршруту со скоростью 60 км/ч, а очки покажут всё как в дороге.', maxLines: 4})
          .style({width: w, fontSize: 13, textColor: MUTED}),
        Space(6),
        Row({}, [
          Button({label: 'Демо-поездка'}).design({kind: 'secondary'}).style({width: Dimension.percent(0.48)})
            .onClick(() => this.run(async () => { engine.startDemo(); return 'поехали' })),
          Space(8),
          Button({label: 'Стоп демо'}).design({kind: 'secondary'}).style({width: Dimension.percent(0.48)})
            .onClick(() => engine.stopDemo()),
        ]).style({width: w}),
        Space(24),
      ]).style({padding: 16}),
    ]).style({width: Dimension.percent(1), height: Dimension.percent(1)})
  }

  private markRow(w: State<number>, a: [CameraKind, string], b: [CameraKind, string]): UI {
    return Row({}, [
      Button({label: a[1]}).design({kind: 'primary'}).style({width: Dimension.percent(0.48)})
        .onClick(() => this.run(() => engine.mark(a[0]))),
      Space(8),
      Button({label: b[1]}).design({kind: 'primary'}).style({width: Dimension.percent(0.48)})
        .onClick(() => this.run(() => engine.mark(b[0]))),
    ]).style({width: w})
  }

  private go(p: Place): void {
    this.run(async () => {
      if (!engine.hasFix()) {
        // Desk testing without GPS: start from Fountain Square.
        engine.placeAt({name: 'start', lat: 40.3707, lon: 49.8366})
      }
      await engine.navigateTo(p)
      return ''
    })
  }

  private run(task: () => Promise<string>): void {
    task()
      .then(msg => { if (msg) Toast.show(msg) })
      .catch(e => Toast.show(describe(e)))
  }
}
