# Полная автономная поставка Kafedra Planner

## Нормальный сценарий

Для новой установки и обновления нужны **два файла из одного [выпуска](https://github.com/f2re/kafedra-planner/releases/latest)**. Сохраните рядом `install-kafedra-planner.sh` и один архив `.tar.gz` для своей ОС и архитектуры amd64. Поддерживаются Debian 12, Astra Linux 1.7 и 1.8. Оставьте исходные имена файлов.

Откройте терминал в этой папке и запустите

```bash
sudo bash ./install-kafedra-planner.sh
```

Распаковка, выдача прав на запуск и ручные команды SQL не требуются. Установщик выберет архив, сверит встроенную контрольную сумму и установит недостающие пакеты из комплекта. После завершения откройте адрес из сообщения установщика. По умолчанию на самом сервере это [http://127.0.0.1:8080](http://127.0.0.1:8080). При первом входе задайте PIN. При обновлении остаётся прежний PIN.

Для опубликованных установщиков начиная с версии 0.4.13 контрольные суммы входят в скрипт. Файлы `.sha256` и `SHA256SUMS` для независимой сверки по-прежнему доступны. Для старых выпусков и отдельных сборок из исходников оставьте соответствующий `.sha256` рядом с архивом.

Если нужно узнать имя подходящего файла до установки, выполните `bash ./install-kafedra-planner.sh --print-selection`. Это диагностическая команда. Интернет на целевой машине не требуется.

## Что входит в full bundle

- приложение, миграции, static UI и systemd units;
- закреплённый Node.js 24 LTS;
- managed CPython для локального OCR orchestration;
- полное air-gap `.deb`-замыкание document capabilities;
- Tesseract и языки `rus`/`eng`;
- Poppler (`pdftotext`, `pdftoppm`);
- LibreOffice Writer/Calc/Core и базовые шрифты;
- `release.json`, `deployment.json`, внутренний manifest и внешний SHA-256.

Пакеты распознавания не скачиваются после установки и не зависят от доступности внешнего репозитория на рабочей машине.

## Target profile и совместимость

`.deb`-слой нельзя переносить между Debian 12, Astra 1.7 и Astra 1.8. Внутренний `os-packages/source-os.env` фиксирует family, `ID`, `VERSION_ID`, architecture и package contract.

По данным ОС и архитектуре установщик из выпуска находит свой архив и сверяет SHA-256 до распаковки. Если нужного файла нет, он сообщает точное имя. Можно держать в одной папке несколько версий и комплектов для разных машин. Для Astra уровни обновлений 1.7.x относятся к серии 1.7, а 1.8.x — к 1.8.

При несовпадении профиля или контрольной суммы установка останавливается до изменения пакетов, остановки служб, миграций SQLite и переключения `/opt/kafedra-planner/current`.

## Package contract v2

Package layer имеет два обязательных признака:

```text
DEPENDENCY_CLOSURE=full-airgap-v2
TARGET_INSTALL_POLICY=additive-only-v2
```

`full-airgap-v2` означает, что на matching build/reference-машине вычислено полное dependency closure для отсутствующих системных компонентов.

`additive-only-v2` означает, что target installer может только доустановить отсутствующие пакеты. Он не имеет права обновлять, понижать или удалять уже установленный пакет ОС.

Версии в `packages.tsv` — inventory/evidence содержимого bundle, а не target pinning. Команды вида `package=version`, `--allow-downgrades` и автоматический `apt --fix-broken` запрещены.

## Что делает installer

Перед системной package transaction выполняются:

```text
dpkg --audit
apt-get check
```

Затем installer определяет реально отсутствующие возможности:

- `unzip`;
- `pdftotext`/`pdftoppm` → `poppler-utils`;
- Tesseract и языки `rus`/`eng`;
- LibreOffice Writer/Calc/Core и шрифты.

В `KAFEDRA_APT_MODE=bundle` установка выполняется только из локального package payload соответствующей ОС. Политика APT остаётся additive-only: без upgrade, downgrade и remove.

Если package database target была конфликтной ещё до запуска (`dpkg --audit`/`apt-get check`), installer не пытается автоматически чинить чужое состояние системы без явного указания. Он не запускает слепой `apt --fix-broken` и не подменяет установленные vendor revisions.

При наличии неудовлетворённых зависимостей (например, из-за несовпадения версий библиотек и утилит `acl`, `attr`, `bzip2`, `debconf-i18n`, `libc6-dev`, `perl` в Astra Linux 1.7):

1. **Ручное согласование пакетов** из репозиториев ОС:
   ```bash
   sudo apt-get update
   sudo apt-get install --reinstall -y acl attr bzip2 debconf-i18n debconf-utils libc6-dev libparsec-aud3 perl
   # или комплексное обновление:
   sudo apt-get dist-upgrade -y
   ```
2. **Автоматическое согласование при установке**:
   ```bash
   sudo ./install.sh --fix-packages
   ```
3. **Автономная установка ядра приложения** (без ожидания починки системного APT):
   ```bash
   sudo ./install.sh --allow-degraded
   ```
   В этом режиме активируются ядро приложения, база данных SQLite, встроенные Node.js и Python runtime, веб-интерфейс и службы systemd.

## Строгая активация OCR/PDF/Office

Full bundle является обещанием полноценного document runtime. До переключения `current` installer обязан подтвердить:

- `pdftotext` и `pdftoppm`;
- Tesseract с языками `rus` и `eng`;
- LibreOffice;
- managed Python;
- `smoke_pdf` и `smoke_tesseract`;
- `scripts/recognition/ocr.py doctor --languages rus+eng --self-test`.

Если любой обязательный компонент не работает, новый full release не активируется. Предыдущий release, SQLite, source/evidence, конфигурация и PIN остаются без изменений.

Проверка установленной системы:

```bash
sudo /opt/kafedra-planner/current/scripts/offline/doctor.sh
```

## Сохранение пакетов и автономный repair

После успешного strict preflight проверенный package payload копируется в installer-owned immutable cache:

```text
/var/cache/kafedra-planner/os-packages/<target-profile>/<manifest-sha256>/
```

Установленный release хранит проверенный указатель на cache. Исходную флешку или каталог установки после успешной установки можно убрать.

Восстановление отсутствующих document capabilities:

```bash
sudo /opt/kafedra-planner/current/scripts/offline/doctor.sh --repair
```

`--repair` сначала проверяет digest и target profile сохранённого cache, затем выполняет только допустимую additive-only установку отсутствующих компонентов и повторяет строгий doctor. Повреждённый, изменённый или чужой по профилю cache отклоняется.

## Данные и update

Стандартные пути:

```text
приложение: /opt/kafedra-planner/current
данные:     /var/lib/kafedra-planner
SQLite:     /var/lib/kafedra-planner/kafedra-planner.sqlite3
backup:     /var/backups/kafedra-planner
config:     /etc/kafedra-planner/kafedra-planner.env
```

Повторный запуск wrapper — штатный update. До изменяющего обновления создаётся и проверяется backup; release подготавливается через staging и атомарное переключение `current`; при ошибке приложения внешний transaction wrapper возвращает предыдущий release/data state.

Package deployment имеет один стандартный контур данных. Нестандартный `KAFEDRA_DATABASE_PATH` не угадывается и должен остановить update до остановки работающих служб и миграций.

## Локальная сборка

Если нужен диагностический или внутренний bundle, его следует собирать только на reference Debian/Astra той же серии и architecture, что target:

```bash
npm run bundle:offline
```

`build-full-bundle.sh` записывает фактический профиль build OS в `source-os.env`; подмена family/series вручную не допускается.

## GitHub Release и Astra

Release/GRACE риск-контур из одного exact SHA строит и проверяет три target archive:

```text
Debian 12 amd64
Astra Linux 1.7 amd64
Astra Linux 1.8 amd64
```

Для Astra используются официальные matching Astra Linux UBI reference images. Они применяются только внутри CI/release для сборки и проверки; production Docker не требует.

Каждый archive затем устанавливается на matching reference target с отключённой сетью через тот же штатный wrapper. Проверяются systemd, API/worker, strict OCR/Poppler/LibreOffice doctor, повторная установка/update и автономный `doctor.sh --repair` после удаления исходного `/installer`.

Только прошедший этот контур archive может попасть в GitHub Release; заново собирать artifact после acceptance нельзя.

Контейнерная reference-проверка не заменяет эксплуатационную приёмку на реальной Astra Linux с фактическими ведомственными vendor revisions, реальными документами и сценариями update/rollback. Она выполняется по [TARGET_ACCEPTANCE.md](TARGET_ACCEPTANCE.md).

## Дополнительные режимы

`KAFEDRA_APT_MODE=auto` разрешён для диагностических/локальных сценариев и может использовать системные sources до перехода к локальному payload. Каноническая автономная установка выпуска использует `KAFEDRA_APT_MODE=bundle`.

Режим `KAFEDRA_DOCTOR_ALLOW_DEGRADED=true` предназначен только для явной диагностики ядра приложения на уже повреждённой машине. Он не используется как замена strict full-bundle acceptance и не может сделать неполный release публикуемым.
