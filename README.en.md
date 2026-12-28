# Kafedra Planner

[Русский](README.md) · [English](README.en.md) · [Releases](https://github.com/f2re/kafedra-planner/releases) · [Release notes](docs/releases/0.4.17.md)

Kafedra Planner helps academic departments manage documents, plans, assignments and meetings. It runs offline on Debian and Astra Linux. Docker and a language model are optional.

> Current milestone: **`0.4.17`** · SQLite schema **39**

Create [acknowledgement sheets](docs/UX_FLOWS.md#листы-доведения) for selected staff, download a blank DOCX or print a PDF with confirmed signatures. When importing meeting minutes, review suggestions for a missing topic or resolution alongside the source passage.

## Install or update

1. Open [GitHub Releases](https://github.com/f2re/kafedra-planner/releases) and find the assets for **v0.4.17**. If the installer is missing, wait for publication. GitHub’s **Source code** archives cannot install the application.
2. Put **two files** from that release in the same folder — `install-kafedra-planner.sh` and one matching `kafedra-planner-…tar.gz` archive. Keep the original filenames.

   | System | Look for these strings in the archive name |
   | --- | --- |
   | Debian 12 | `debian-12` and `amd64` |
   | Astra Linux 1.7 | `astra-1.7` and `amd64` |
   | Astra Linux 1.8 | `astra-1.8` and `amd64` |

3. Open a terminal in that folder and run one command.

   ```bash
   sudo bash ./install-kafedra-planner.sh
   ```

4. Open the address printed by the installer. Set a four-digit PIN on first use or use your existing PIN after an update.

The installer verifies the archive against its embedded SHA-256 digest, extracts the files and installs missing components offline. The separate `.sha256` file is optional. Project Control packages are for a separate deployment method.

**Upgrading from v0.4.16** uses the same command. The installer backs up your data and upgrades the SQLite schema from 38 to 39 automatically. No intermediate releases or manual SQL are required. An existing loopback binding stays local. Rollback restores assistant settings as well.

[Installation](docs/GITHUB_RELEASES.md) · [Offline deployment](docs/OFFLINE_INSTALL.md) · [Backup and restore](docs/BACKUP_RESTORE.md)

## First steps

The interface and operating guides are in Russian.

- **Документы → Добавить документы** uploads one or more files. Once uploaded, originals stay intact and processing continues after you close the tab.
- **Планы → Мероприятия и план на месяц** combines events from multiple plans. Edit the printable wording, choose a template and download a DOCX while preserving the original deadlines.
- **Поручения → Выполнено** marks an assignment complete and updates its plan, calendar and reporting status. Attachments are optional.
- **Заседания** imports a year of meeting minutes in one batch. Review uncertain dates, decisions and assignees against the source.

## Local assistant

Select **Ассистент** in the top bar or press `Alt+A`. For chat, code generation and document analysis, install a local model separately on the Planner server. Start the model server, open the connection indicator, enable AI and check the connection.

- **Чат** keeps a conversation without automatically adding documents from the archive.
- **Плагины → Программа** generates JavaScript from a description. Use **Предложить** to draft code, **Выполнить** to test it against examples and **Доработать** to revise a saved program. Programs run without a model and cannot access files or the network. **Команда ИИ** uses the model on each run.
- **Разбор ИИ** displays excerpts and line numbers on the document card. The worker automatically processes current versions of new and existing active documents with extracted text. Missing parts can be retried.

[Assistant guide](docs/LLM_ASSISTANT_TOOLS.md) · [Search](docs/SEMANTIC_SEARCH.md) · [Monthly plans](docs/MULTILEVEL_PLANS.md) · [Templates](docs/EVENT_TEMPLATES.md) · [Meeting minutes](docs/PROTOCOL_IMPORT.md) · [Docomator employee import](docs/DOCOMATOR_PEOPLE_IMPORT.md)

<details>
<summary>Diagnostics and restart</summary>

```bash
cat /opt/kafedra-planner/current/VERSION
sudo /opt/kafedra-planner/current/scripts/offline/doctor.sh
sudo systemctl status --no-pager -l kafedra-planner-api.service kafedra-planner-worker.service
sudo journalctl -u kafedra-planner-api.service -u kafedra-planner-worker.service -n 100 --no-pager
```

Restart the application and worker if needed.

```bash
sudo systemctl restart kafedra-planner-api.service kafedra-planner-worker.service
```

Restart `kafedra-planner-llama.service` separately only when using the managed model server.

</details>

<details>
<summary>Development</summary>

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run docs:check
npm test
npm run smoke
```

[Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md) · [Validation](docs/VALIDATION.md) · [Release candidate](docs/RELEASE_CANDIDATE.md) · [Target acceptance](docs/TARGET_ACCEPTANCE.md)

</details>

[Security](SECURITY.md) · [MIT license](LICENSE)
