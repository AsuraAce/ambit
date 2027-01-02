# Changelog

## [0.20.2](https://github.com/AsuraAce/ambit/compare/v0.20.1...v0.20.2) (2027-01-02)

### Highlights

* **Safer masking:** a picture you mask is hidden at once instead of fading into the blur. Masking a selection now also reaches selected images that your current search hides, and Ambit never offers to unmask images you cannot see.
* **Smoother viewing:** the sidebar no longer flickers while you step through images, switching views no longer flashes, and one press of Esc closes the viewer even when a tooltip is open.
* **Overwritten images:** when you save a new picture over an old one, Ambit now makes a new thumbnail for it.
* **Clear message when loading fails:** if images cannot be loaded, Ambit says so right there and offers Retry.
* **Safer deleting:** a file that cannot go to the Recycle Bin, for example on a network drive, is now kept and Ambit shows an error. Before, such a file could be deleted for good.
* **No long first start:** your library stays as it is.

The full list of changes follows.


### Bug Fixes

* **collections:** roll back only the fields a failed action changed ([#783](https://github.com/AsuraAce/ambit/issues/783)) ([3308da4](https://github.com/AsuraAce/ambit/commit/3308da4da25887a7a65a3a0c47be3578051eb0bb))
* **filters:** reload counts and statistics whose first load missed a change ([#787](https://github.com/AsuraAce/ambit/issues/787)) ([d161774](https://github.com/AsuraAce/ambit/commit/d161774a3efc0558e67d5a87db406a261a86e987)), closes [#769](https://github.com/AsuraAce/ambit/issues/769)
* **library:** fade thumbnails in so a view switch does not flash ([#800](https://github.com/AsuraAce/ambit/issues/800)) ([0064966](https://github.com/AsuraAce/ambit/commit/0064966cb19290b4a96d57519ecc6a5cbb9cedda))
* **library:** never offer to unmask selected images that are not shown ([#805](https://github.com/AsuraAce/ambit/issues/805)) ([d10f2b2](https://github.com/AsuraAce/ambit/commit/d10f2b2070719f9929141d2d8087753daf46dbab)), closes [#786](https://github.com/AsuraAce/ambit/issues/786)
* **library:** say where loading images failed, with Retry ([#797](https://github.com/AsuraAce/ambit/issues/797)) ([2ba1d05](https://github.com/AsuraAce/ambit/commit/2ba1d0504f2ece62abfaaa9567362a973ae75d3c))
* **library:** toggle the mask on selected images outside the results ([#785](https://github.com/AsuraAce/ambit/issues/785)) ([28ec5b4](https://github.com/AsuraAce/ambit/commit/28ec5b43263f846fb1212baca9b1b5dd0fe52767))
* **maintenance:** do not save a recovered prompt during an owner switch ([#780](https://github.com/AsuraAce/ambit/issues/780)) ([51d0e7b](https://github.com/AsuraAce/ambit/commit/51d0e7b3d201652d4c6844f68f4703e1a2f2e439)), closes [#715](https://github.com/AsuraAce/ambit/issues/715)
* **privacy:** hide a picture at once when it becomes masked ([#806](https://github.com/AsuraAce/ambit/issues/806)) ([150350a](https://github.com/AsuraAce/ambit/commit/150350a6858ce469c938c281d2fc930923183fa9))
* **thumbnails:** refresh the thumbnail of an overwritten image ([#796](https://github.com/AsuraAce/ambit/issues/796)) ([e6f5987](https://github.com/AsuraAce/ambit/commit/e6f5987bf35fd8a2e8f09ead7ffd491932a3b6b5))
* **viewer:** clear stale state of a referenced image ([#778](https://github.com/AsuraAce/ambit/issues/778)) ([d0c12a0](https://github.com/AsuraAce/ambit/commit/d0c12a089928b8560efc80898393e1ae18e7de98)), closes [#770](https://github.com/AsuraAce/ambit/issues/770)
* **viewer:** close the viewer with one Escape while a tooltip is open ([#790](https://github.com/AsuraAce/ambit/issues/790)) ([3f9667a](https://github.com/AsuraAce/ambit/commit/3f9667a503dacf64e8a1c7d2e75d089ce154a3f1))
* **viewer:** ignore a pending reference after the viewer closes ([#793](https://github.com/AsuraAce/ambit/issues/793)) ([c804f5f](https://github.com/AsuraAce/ambit/commit/c804f5f736616bcbf4b59b871d830831d4f82c95))
* **viewer:** stop the sidebar flickering while stepping through images ([#795](https://github.com/AsuraAce/ambit/issues/795)) ([92bb126](https://github.com/AsuraAce/ambit/commit/92bb12630b5178656eaca40a7c3d2a716b2e9b29))

## [0.20.1](https://github.com/AsuraAce/ambit/compare/v0.20.0...v0.20.1) (2027-01-01)


### Highlights

* **Security update:** Ambit now uses a newer version of SQLite, the database that stores your library. It fixes a security problem that a specially made database file on your computer could have used. The risk for Ambit was low.
* **Nothing else changes:** your library and settings stay as they are, and there is no long first start.

The full list of changes follows.


### Bug Fixes

* **deps:** update SQLite for a security advisory ([#776](https://github.com/AsuraAce/ambit/issues/776)) ([5c0f46c](https://github.com/AsuraAce/ambit/commit/5c0f46cad42e686787bf7d7241275ebd01cc3291))

## [0.20.0](https://github.com/AsuraAce/ambit/compare/v0.19.0...v0.20.0) (2027-01-01)


### Highlights

* **Smart collections are easier to make:** set a search or filter, then choose "Make Smart Collection" in the collection editor. Ambit asks first and tells you how many images would leave the collection.
* **Faster removal:** the question closes as soon as your images are removed from the library.
* **Krea2 Turbo prompts:** images made with this ComfyUI template show the prompt you typed again.
* **More reliable collections:** covers update when you remove the rules, and a removed image no longer comes back while the collection loads.
* **Safer prompt edits:** editing an image opened through a reference now uses the prompt you see.

The full list of changes follows.


### Features

* **collections:** make smart collections easy to find and ask before images leave ([#759](https://github.com/AsuraAce/ambit/issues/759)) ([cbf8b00](https://github.com/AsuraAce/ambit/commit/cbf8b00be0aeb7278459a3df7a2bd4f7f00de556))


### Bug Fixes

* **collections:** choose a new cover when smart rules are removed ([#764](https://github.com/AsuraAce/ambit/issues/764)) ([c78a9fe](https://github.com/AsuraAce/ambit/commit/c78a9fea5438c3027e5ad4bf094a682a209a5b0d))
* **collections:** keep a removed image from returning while the collection loads ([#766](https://github.com/AsuraAce/ambit/issues/766)) ([fe31412](https://github.com/AsuraAce/ambit/commit/fe3141221ba506494b4bc17f96e6aedeb9730ba4)), closes [#730](https://github.com/AsuraAce/ambit/issues/730)
* **comfyui:** show the typed prompt of the Krea2 Turbo template ([#763](https://github.com/AsuraAce/ambit/issues/763)) ([6fdbb69](https://github.com/AsuraAce/ambit/commit/6fdbb69a7fbb2d8213107eb71ea90118ed773408))
* **viewer:** edit the prompt the viewer shows for a referenced image ([#768](https://github.com/AsuraAce/ambit/issues/768)) ([70eb098](https://github.com/AsuraAce/ambit/commit/70eb098cbc5debb48eb647ac5d0cac0f62f7d23b))


### Performance Improvements

* **library:** close the remove question as soon as the images are removed ([#762](https://github.com/AsuraAce/ambit/issues/762)) ([b08ebcb](https://github.com/AsuraAce/ambit/commit/b08ebcb7414e31d628aaf648e2ba25cd24213443))

## [0.19.0](https://github.com/AsuraAce/ambit/compare/v0.18.0...v0.19.0) (2026-12-30)


### Before you update

* **Older versions cannot open your library after this update.** Ambit saves a copy first, so you can still go back.
* **The first start takes longer,** up to a few minutes with a very large library. Please keep Ambit open.
* **You need free disk space:** about 1.2 times your library file.
* **Your image files are not changed.**

To go back to an older version, follow the [troubleshooting guide](https://github.com/AsuraAce/ambit/blob/main/docs/manual/troubleshooting.md#i-want-to-go-back-to-an-earlier-version) on GitHub.


### Highlights

* **Faster search:** word searches, the filter panel and smart collections with words load faster in large libraries.
* **Safer removal:** Maintenance now asks before it removes images from your library, and "Current Filter" stays inside the LoRA or collection you chose.
* **A reliable gallery:** scrolling no longer repeats or skips images, and pinning keeps your sort order.
* **Correct smart collections:** a collection with a single LoRA now shows only images made with that LoRA.
* **Works offline:** the gallery and filters keep loading when your computer loses its internet connection.

The full list of changes follows.


### Features

* **library:** back up the library before an update changes it ([#755](https://github.com/AsuraAce/ambit/issues/755)) ([9de93d9](https://github.com/AsuraAce/ambit/commit/9de93d9741ba56da8ba9f8aac9f5085f62916d70))


### Bug Fixes

* **deps:** clear the D-Bus advisories in the Rust audit ([#756](https://github.com/AsuraAce/ambit/issues/756)) ([7ccd369](https://github.com/AsuraAce/ambit/commit/7ccd369273f207b088beeb8ffaa4095ac26ed619))
* **library:** continue the gallery exactly where the last page ended ([#736](https://github.com/AsuraAce/ambit/issues/736)) ([d97fc1e](https://github.com/AsuraAce/ambit/commit/d97fc1e4fe207557314d00be4e709785cd29bf71))
* **library:** keep a reload that loading more or a first load would drop ([#742](https://github.com/AsuraAce/ambit/issues/742)) ([70e2ce7](https://github.com/AsuraAce/ambit/commit/70e2ce7d1edeedaec6826e08a6193c2886ac73f3))
* **library:** keep changes made while images load and reload Maintenance after a sync ([#726](https://github.com/AsuraAce/ambit/issues/726)) ([43960a3](https://github.com/AsuraAce/ambit/commit/43960a3766cc05a5de65585536a45e27c277bf6e))
* **library:** keep reading the local library while the computer is offline ([#754](https://github.com/AsuraAce/ambit/issues/754)) ([2a93217](https://github.com/AsuraAce/ambit/commit/2a9321785380334fa0f5ce6597bc1fc506bf5228)), closes [#727](https://github.com/AsuraAce/ambit/issues/727)
* **library:** keep the gallery list right when pins change during a refresh ([#738](https://github.com/AsuraAce/ambit/issues/738)) ([1eb5650](https://github.com/AsuraAce/ambit/commit/1eb565082e70c72434c6be126407841baa7c17b3))
* **library:** keep the sort order when pinning and act on the whole selection ([#732](https://github.com/AsuraAce/ambit/issues/732)) ([f185681](https://github.com/AsuraAce/ambit/commit/f18568118de65e58b7a48c69789b4bc34ceb431c))
* **library:** reload a view whose first load missed a saved pin ([#741](https://github.com/AsuraAce/ambit/issues/741)) ([99ba0c7](https://github.com/AsuraAce/ambit/commit/99ba0c7877d2d1ceebbf5f6f790b234f8fc2da5e))
* **maintenance:** ask before removing an image from the viewer ([#743](https://github.com/AsuraAce/ambit/issues/743)) ([620e1ed](https://github.com/AsuraAce/ambit/commit/620e1ed27bea87b6434d8e3ab2751ae7cd41274c))
* **maintenance:** ask before removing images from the Missing and Untagged lists ([#744](https://github.com/AsuraAce/ambit/issues/744)) ([22a27c8](https://github.com/AsuraAce/ambit/commit/22a27c887e6f9c540eaf8c71b4cec164e3cd016f))
* **maintenance:** keep Current Filter to the chosen LoRA and collection ([#750](https://github.com/AsuraAce/ambit/issues/750)) ([afcfd0a](https://github.com/AsuraAce/ambit/commit/afcfd0a173dcf5042553d16fa3b00e230082582a))
* **maintenance:** keep the Removed and Missing lists current after a removal or restore ([#745](https://github.com/AsuraAce/ambit/issues/745)) ([f31521c](https://github.com/AsuraAce/ambit/commit/f31521c54d7149f2c08c80776cf3fbf4ee164617))
* **maintenance:** show images from Move to Gallery in lists that were loaded before ([#746](https://github.com/AsuraAce/ambit/issues/746)) ([a3cb0db](https://github.com/AsuraAce/ambit/commit/a3cb0db52d1ba38ecc58950645f2bb37f04d1f44))
* **search:** keep a smart collection to its LoRA when it has only one ([#749](https://github.com/AsuraAce/ambit/issues/749)) ([66b1a45](https://github.com/AsuraAce/ambit/commit/66b1a4531930f6cceb6674e13699d3254a40fff4))
* **viewer:** show the remove question above the viewer and forget it on cancel ([#724](https://github.com/AsuraAce/ambit/issues/724)) ([635215e](https://github.com/AsuraAce/ambit/commit/635215ef9344b1d6ef4c4cb2cdf7b45130bc97a3))


### Performance Improvements

* **filters:** find the matching images once for the whole filter panel ([#752](https://github.com/AsuraAce/ambit/issues/752)) ([ca4ba0f](https://github.com/AsuraAce/ambit/commit/ca4ba0f5a6a8f1c3a152687221bfd0e8e3b4815c))
* **filters:** refresh tool and unknown-model filters without full scans ([#712](https://github.com/AsuraAce/ambit/issues/712)) ([c2522e3](https://github.com/AsuraAce/ambit/commit/c2522e35474815e33b8f730d3af60f798f26f333))
* **filters:** start the filter panel 0.3 seconds after a search ([#753](https://github.com/AsuraAce/ambit/issues/753)) ([a616b44](https://github.com/AsuraAce/ambit/commit/a616b4459b7496c37a1b6ac3801078fb03d7ca72))
* **search:** keep the prompts in their own small table ([#748](https://github.com/AsuraAce/ambit/issues/748)) ([7839895](https://github.com/AsuraAce/ambit/commit/7839895b09c09b74498f8ce69d1363ef00ba561f))

## [0.18.0](https://github.com/AsuraAce/ambit/compare/v0.17.0...v0.18.0) (2026-12-24)


### Before you update

**No going back to an older version:** Once Ambit 0.18.0 has opened your library, Ambit 0.17.0 and older can no longer open it. Your images and library data are kept.


### Features

* **viewer:** line up the nodes in the workflow graph's Tidy layout ([#682](https://github.com/AsuraAce/ambit/issues/682)) ([06b9171](https://github.com/AsuraAce/ambit/commit/06b9171d8d4c110f32ae04f985e8482c375be94c))
* **viewer:** open the workflow graph from a small picture in the Workflow tab ([#662](https://github.com/AsuraAce/ambit/issues/662)) ([28f0475](https://github.com/AsuraAce/ambit/commit/28f0475c64e932b53f69da613d25fc4049a05e03))


### Bug Fixes

* **collections:** act on the right-clicked image in the collection dialog ([#709](https://github.com/AsuraAce/ambit/issues/709)) ([28b4416](https://github.com/AsuraAce/ambit/commit/28b44166da8c29a9a57739c9a030a7aaf59de54f))
* **collections:** count only visible images in privacy hide mode ([#652](https://github.com/AsuraAce/ambit/issues/652)) ([649ac0a](https://github.com/AsuraAce/ambit/commit/649ac0a47329bb635246e40c7305c9f776804252))
* **deps:** update serde_json to 1.0.157 for security advisories ([#705](https://github.com/AsuraAce/ambit/issues/705)) ([7538552](https://github.com/AsuraAce/ambit/commit/753855245ed9a2f831c861e69fdcac9da238dfc2))
* **deps:** update ws and protobufjs for security advisories ([#653](https://github.com/AsuraAce/ambit/issues/653)) ([0a3b47b](https://github.com/AsuraAce/ambit/commit/0a3b47bc35c66e04013b24f44119a22176b1ab78))
* **export:** keep earlier zips when the archive name is taken ([#669](https://github.com/AsuraAce/ambit/issues/669)) ([92e4826](https://github.com/AsuraAce/ambit/commit/92e4826dbd73d3a2e281f5f291a57dbbcd928a7a)), closes [#628](https://github.com/AsuraAce/ambit/issues/628)
* **export:** keep same-named images in one zip ([#670](https://github.com/AsuraAce/ambit/issues/670)) ([3abfde9](https://github.com/AsuraAce/ambit/commit/3abfde9eaf4f1c226210f272d7dbd87e53145da1))
* **library:** keep the intermediate mark on an image reverted to its original ([#698](https://github.com/AsuraAce/ambit/issues/698)) ([c36a9b1](https://github.com/AsuraAce/ambit/commit/c36a9b1b3e6c04a6f4ebda98760b6599f4da36c0)), closes [#696](https://github.com/AsuraAce/ambit/issues/696)
* **library:** refresh the gallery after changing the intermediate mark ([#704](https://github.com/AsuraAce/ambit/issues/704)) ([cbdb108](https://github.com/AsuraAce/ambit/commit/cbdb108b5713f7715756754e2dfd771a9d58fd19))
* **library:** stop offering the intermediate mark for videos ([#702](https://github.com/AsuraAce/ambit/issues/702)) ([a93e083](https://github.com/AsuraAce/ambit/commit/a93e08307827c3438dc6ce3059703729235a21f6))
* **metadata:** keep a manual intermediate mark through refreshes ([#701](https://github.com/AsuraAce/ambit/issues/701)) ([ca68326](https://github.com/AsuraAce/ambit/commit/ca6832671e4aafee72c88c6b5a2219a44b6bd3c7)), closes [#699](https://github.com/AsuraAce/ambit/issues/699)
* **metadata:** keep edited prompts, models and generators through refreshes ([#691](https://github.com/AsuraAce/ambit/issues/691)) ([5b3bbf1](https://github.com/AsuraAce/ambit/commit/5b3bbf120cff3418e469513517b60a5d3138b5a4))
* **privacy:** stats and facets read as loading after a privacy-scope change ([#648](https://github.com/AsuraAce/ambit/issues/648)) ([1eeb8f3](https://github.com/AsuraAce/ambit/commit/1eeb8f3f202f78e2fc01e1053e8c3e6451286da5))
* **privacy:** viewer model options offer only checkpoint names from visible images ([#651](https://github.com/AsuraAce/ambit/issues/651)) ([9ac08c5](https://github.com/AsuraAce/ambit/commit/9ac08c5f8fd69aef5a1930aa985a346eef2fe168))
* **thumbnails:** make thumbnails for images old versions marked damaged ([#697](https://github.com/AsuraAce/ambit/issues/697)) ([6cde3fc](https://github.com/AsuraAce/ambit/commit/6cde3fc825a9ef2f4a0c0cde6d5988e308af2afd)), closes [#620](https://github.com/AsuraAce/ambit/issues/620)
* **viewer:** close the viewer after stepping from an image to a video ([#664](https://github.com/AsuraAce/ambit/issues/664)) ([4a82bc8](https://github.com/AsuraAce/ambit/commit/4a82bc8b249959943f9c8ce372944b5019d63b0d))
* **viewer:** close three gaps around edited prompts ([#695](https://github.com/AsuraAce/ambit/issues/695)) ([dde8991](https://github.com/AsuraAce/ambit/commit/dde8991749283e8be507d0b678b7c8e623a53286))
* **viewer:** fade in the workflow picture and show a hand cursor on it ([#666](https://github.com/AsuraAce/ambit/issues/666)) ([71e128c](https://github.com/AsuraAce/ambit/commit/71e128c1420664b63193a5dc045563421e1be39c)), closes [#640](https://github.com/AsuraAce/ambit/issues/640)
* **viewer:** keep an edited prompt's header on one line with one pencil ([#689](https://github.com/AsuraAce/ambit/issues/689)) ([31849b4](https://github.com/AsuraAce/ambit/commit/31849b4065e3590ab0652f0b9ea70a90c8f3c244))
* **viewer:** keep Enter from opening the gallery card behind the viewer ([#674](https://github.com/AsuraAce/ambit/issues/674)) ([e001baf](https://github.com/AsuraAce/ambit/commit/e001baf83a435f95405794676f3f54ea969b23b3)), closes [#668](https://github.com/AsuraAce/ambit/issues/668)
* **viewer:** keep Space and the arrow keys working on a video opened from the gallery ([#667](https://github.com/AsuraAce/ambit/issues/667)) ([0effb12](https://github.com/AsuraAce/ambit/commit/0effb1294b1e5d7246c40d784f7ec29d24ab79d2)), closes [#544](https://github.com/AsuraAce/ambit/issues/544)
* **viewer:** keep the screen in step with a metadata revert ([#681](https://github.com/AsuraAce/ambit/issues/681)) ([f5e3b69](https://github.com/AsuraAce/ambit/commit/f5e3b69031707666bdd88354e386e7dcb81e715d)), closes [#672](https://github.com/AsuraAce/ambit/issues/672)
* **viewer:** keep the stored original prompt when a second field is edited ([#694](https://github.com/AsuraAce/ambit/issues/694)) ([aa5c5ea](https://github.com/AsuraAce/ambit/commit/aa5c5ea059f13c48d23ff370ba5c640a64b2ede8))
* **viewer:** keep the Workflow panel private, stable and scrolled to the followed node ([#657](https://github.com/AsuraAce/ambit/issues/657)) ([4c01ce5](https://github.com/AsuraAce/ambit/commit/4c01ce55d1cd94e3e6197bd5732be8d42440a824))
* **viewer:** save edited prompts, models and generators ([#685](https://github.com/AsuraAce/ambit/issues/685)) ([9dc292b](https://github.com/AsuraAce/ambit/commit/9dc292bb21eea01fc7657a9115995fcde23abf96)), closes [#282](https://github.com/AsuraAce/ambit/issues/282)
* **viewer:** show the original model after a revert ([#706](https://github.com/AsuraAce/ambit/issues/706)) ([e193965](https://github.com/AsuraAce/ambit/commit/e193965c6185d6b7204bcbf56a9844db20b71090))
* **viewer:** tidy the workflow graph's pills, layers and scrollbar, and show tables in notes ([#660](https://github.com/AsuraAce/ambit/issues/660)) ([0a10625](https://github.com/AsuraAce/ambit/commit/0a106254717862f12df68158320ac0e34948d45f))
* **viewer:** undo a metadata edit that could not be saved ([#673](https://github.com/AsuraAce/ambit/issues/673)) ([4dfa995](https://github.com/AsuraAce/ambit/commit/4dfa9953968e52b2175e75ea31aebe33e09ab9a3)), closes [#498](https://github.com/AsuraAce/ambit/issues/498)
* **workflow:** clear the graph's dimming when the floating image is hidden ([#675](https://github.com/AsuraAce/ambit/issues/675)) ([ed1b802](https://github.com/AsuraAce/ambit/commit/ed1b802baf00f290cd6534229f628b42946357be))


### Performance Improvements

* **metadata:** look up subgraph output links by map in the workflow normalizer ([#659](https://github.com/AsuraAce/ambit/issues/659)) ([7f9b120](https://github.com/AsuraAce/ambit/commit/7f9b12013f45fa468d67607ae656bd62546f83b9))

## [0.17.0](https://github.com/AsuraAce/ambit/compare/v0.16.2...v0.17.0) (2026-11-29)


### Features

* **workflow:** add the workflow canvas data contract ([#614](https://github.com/AsuraAce/ambit/issues/614)) ([45991f7](https://github.com/AsuraAce/ambit/commit/45991f71a7886540691a219f12232faadcb79d14))
* **workflow:** draw the workflow as a read-only node graph ([#619](https://github.com/AsuraAce/ambit/issues/619)) ([a583cc2](https://github.com/AsuraAce/ambit/commit/a583cc2ed2af0c89644a64aeb1f1f97c26bff1e2))
* **workflow:** ease folds and tune the graph's zoom levels (round 2) ([#633](https://github.com/AsuraAce/ambit/issues/633)) ([f1a575e](https://github.com/AsuraAce/ambit/commit/f1a575eb5f40fd4f72cd018866d0bd778a237839))
* **workflow:** fade all but the picked node's connections ([#645](https://github.com/AsuraAce/ambit/issues/645)) ([af97486](https://github.com/AsuraAce/ambit/commit/af9748693dd65e13b57891a5ff6bb384b09fcb2f))
* **workflow:** float the saved image over the graph (P4) ([#638](https://github.com/AsuraAce/ambit/issues/638)) ([5413ffb](https://github.com/AsuraAce/ambit/commit/5413ffbab80cdea746560d4ee82bfd21b70ed0d9))
* **workflow:** fly to clicked nodes, ease zoom flights and add the graph entrance ([#643](https://github.com/AsuraAce/ambit/issues/643)) ([8fb4b9c](https://github.com/AsuraAce/ambit/commit/8fb4b9ce03a6408bba42d8e29dbc7d8f0a4c5071))
* **workflow:** open subgraphs from a row under the node and put the file name in the top bar ([#644](https://github.com/AsuraAce/ambit/issues/644)) ([3a9e987](https://github.com/AsuraAce/ambit/commit/3a9e98712bf88c01afeb46cb6817e2aade7f4644))
* **workflow:** polish the graph's look (P2b) ([#631](https://github.com/AsuraAce/ambit/issues/631)) ([4047216](https://github.com/AsuraAce/ambit/commit/404721662ec747fa4f6f0c4eaebd96f26eb159f1))
* **workflow:** read a workflow graph node by node (P3a) ([#635](https://github.com/AsuraAce/ambit/issues/635)) ([29eda2c](https://github.com/AsuraAce/ambit/commit/29eda2cd6c30f9eb52a2fb257840a33f91cc6889))
* **workflow:** wire shapes, colours and a map for the graph (P3b) ([#637](https://github.com/AsuraAce/ambit/issues/637)) ([52e31cd](https://github.com/AsuraAce/ambit/commit/52e31cdcf28a914e659d3246e2cf5f7408748635))
* **workflow:** zoom to a group from its title pill, and smaller overview pills ([#634](https://github.com/AsuraAce/ambit/issues/634)) ([886e067](https://github.com/AsuraAce/ambit/commit/886e067bad280909ae1789250489e2ef77cfdb93))


### Bug Fixes

* **import:** show the library refresh in the dock after an import's files are written ([#610](https://github.com/AsuraAce/ambit/issues/610)) ([959acb7](https://github.com/AsuraAce/ambit/commit/959acb73fa60a68bd9ad90d362b18f3224063def))
* **import:** show when an import is waiting for the library database ([#612](https://github.com/AsuraAce/ambit/issues/612)) ([2aa171b](https://github.com/AsuraAce/ambit/commit/2aa171b0537570f1800afb4147f11a8121ea8ef1))
* **library:** load gallery tiles without a thumbnail eagerly ([#624](https://github.com/AsuraAce/ambit/issues/624)) ([1647223](https://github.com/AsuraAce/ambit/commit/164722337ef2e6ef79633e44e874c475b0378661))
* **startup:** journal an owner-cache build stopped by a switch as cancelled ([#606](https://github.com/AsuraAce/ambit/issues/606)) ([c51f85a](https://github.com/AsuraAce/ambit/commit/c51f85a0e901dca57b742f3cf66eaf3b6af01815)), closes [#592](https://github.com/AsuraAce/ambit/issues/592)
* **watch:** make Live Watch thumbnails during import ([#626](https://github.com/AsuraAce/ambit/issues/626)) ([6278884](https://github.com/AsuraAce/ambit/commit/6278884c2c12bd6bfc15e0f3e2989d2dfc75f49e))
* **watch:** stop the startup cache repair for Live Watch imports ([#617](https://github.com/AsuraAce/ambit/issues/617)) ([a2c3b70](https://github.com/AsuraAce/ambit/commit/a2c3b709a1a5f0827a73530e0319d0368804c8b3))
* **workflow:** keyboard-only image pointing, frosted and themed search results ([#646](https://github.com/AsuraAce/ambit/issues/646)) ([36a7f99](https://github.com/AsuraAce/ambit/commit/36a7f99b4ae4dcebcefb3fe2f809b1a263ed6617))
* **workflow:** stop the floating image's hover lighting from flickering ([#642](https://github.com/AsuraAce/ambit/issues/642)) ([df57f3c](https://github.com/AsuraAce/ambit/commit/df57f3c20453e6875b65e8193cadc0aab9d6b5c6)), closes [#452](https://github.com/AsuraAce/ambit/issues/452)


### Performance Improvements

* **db:** begin save_images_batch with an immediate transaction ([#611](https://github.com/AsuraAce/ambit/issues/611)) ([cfbf38f](https://github.com/AsuraAce/ambit/commit/cfbf38f097a234c2bdb6876c353871b637f0d12d))

## [0.16.2](https://github.com/AsuraAce/ambit/compare/v0.16.1...v0.16.2) (2026-11-24)


### Bug Fixes

* **watch:** retry Live Watch imports that fail while the database is busy ([#604](https://github.com/AsuraAce/ambit/issues/604)) ([2a8c525](https://github.com/AsuraAce/ambit/commit/2a8c525c7808bddbfb0ccef65c7b828d717fea64))


### Performance Improvements

* **startup:** stop the automatic backup while owner-cache work runs and retry it ([#601](https://github.com/AsuraAce/ambit/issues/601)) ([54be2d3](https://github.com/AsuraAce/ambit/commit/54be2d37d3b2b3405b400540795e1518c8d4ded8))

## [0.16.1](https://github.com/AsuraAce/ambit/compare/v0.16.0...v0.16.1) (2026-11-24)


### Bug Fixes

* **build:** run Vite through Node in build:guard instead of re-resolving pnpm ([#593](https://github.com/AsuraAce/ambit/issues/593)) ([bb78eea](https://github.com/AsuraAce/ambit/commit/bb78eeae6c2c7de386ffcc56b1fc7d24560751ef))
* **invoke:** stop background facet rebuilds when an owner switch starts ([#591](https://github.com/AsuraAce/ambit/issues/591)) ([eadac3a](https://github.com/AsuraAce/ambit/commit/eadac3a4c5e391fd8083ba15d1fa64c6cd2fcec5))
* **library:** show gallery tiles whose thumbnail loaded without needing a hover ([#596](https://github.com/AsuraAce/ambit/issues/596)) ([95f3900](https://github.com/AsuraAce/ambit/commit/95f390066f7e3f4ffdbba766f67e911297527760))
* **library:** show the original for imported tiles that have no thumbnail yet ([#598](https://github.com/AsuraAce/ambit/issues/598)) ([2706c43](https://github.com/AsuraAce/ambit/commit/2706c433cccd167b7b8fe028a750b74f360cdde8))
* **watch:** stop Live Watch imports from moving the folder catch-up cursor ([#595](https://github.com/AsuraAce/ambit/issues/595)) ([4c4e281](https://github.com/AsuraAce/ambit/commit/4c4e281e0ae7805d2381a3022768f36824494968))


### Performance Improvements

* **invoke:** record what an owner switch waits on before the visibility lock ([#589](https://github.com/AsuraAce/ambit/issues/589)) ([adc1508](https://github.com/AsuraAce/ambit/commit/adc15081af8d5d2b21c44a8fc2cc93e94aabf71b))
* **metadata:** run the reparse count only when startup work has cleared and the job is not paused ([#600](https://github.com/AsuraAce/ambit/issues/600)) ([a91ccc8](https://github.com/AsuraAce/ambit/commit/a91ccc820cfbc67bb7f91a4e3e0dfa26e030530b))
* **startup:** hold the automatic backup while an owner-cache build runs ([#586](https://github.com/AsuraAce/ambit/issues/586)) ([4c0d25e](https://github.com/AsuraAce/ambit/commit/4c0d25eab835ccad24ebdb798ece6d42145b7659))
* **startup:** wait for the owner-cache build before the reparse-count scan ([#583](https://github.com/AsuraAce/ambit/issues/583)) ([c183187](https://github.com/AsuraAce/ambit/commit/c183187b9755ce3fed87f96f388a28879c115b6e))

## [0.16.0](https://github.com/AsuraAce/ambit/compare/v0.15.0...v0.16.0) (2026-11-23)


### Features

* **invoke:** browse the previous owner during a user owner switch ([#529](https://github.com/AsuraAce/ambit/issues/529)) ([425be5f](https://github.com/AsuraAce/ambit/commit/425be5fa255c83cf63f6685ab107603ee0507140))
* **invoke:** track the retained owner and refuse writes during an owner switch ([#528](https://github.com/AsuraAce/ambit/issues/528)) ([a58e1d9](https://github.com/AsuraAce/ambit/commit/a58e1d974ba91aca69cf17668508fb4d282cdd13))


### Bug Fixes

* **deps:** update url to 2.5.9 for RUSTSEC-2026-0592 ([#574](https://github.com/AsuraAce/ambit/issues/574)) ([3e9b1a3](https://github.com/AsuraAce/ambit/commit/3e9b1a3b249457f47499f3632ccd2fd42c8d61af))
* **import:** import dropped files and folders in place ([#508](https://github.com/AsuraAce/ambit/issues/508)) ([c2d1e53](https://github.com/AsuraAce/ambit/commit/c2d1e53cfac2accd4448829a1e4c4b5550fead3f))
* **invoke:** clear a collection the new owner can't see on an owner switch ([#576](https://github.com/AsuraAce/ambit/issues/576)) ([ecf3372](https://github.com/AsuraAce/ambit/commit/ecf33721d175b9c83960a5b7817ae54a35397314))
* **logging:** log unhandled promise rejections ([#515](https://github.com/AsuraAce/ambit/issues/515)) ([edec64b](https://github.com/AsuraAce/ambit/commit/edec64b8b58e2056c071603df983a8fe70afc382))
* **metadata:** pause the reparse during owner switches and keep late startup events ([#555](https://github.com/AsuraAce/ambit/issues/555)) ([262f6ae](https://github.com/AsuraAce/ambit/commit/262f6ae2223aea02a6d12086657d5e3eb9960d2d))
* **metadata:** recount the reparse total after a pause ([#560](https://github.com/AsuraAce/ambit/issues/560)) ([5e8533a](https://github.com/AsuraAce/ambit/commit/5e8533a0e15e9ccffabd0f9801969c50bf46b8d2))
* **viewer:** copy the image itself to the clipboard ([#507](https://github.com/AsuraAce/ambit/issues/507)) ([5e82a84](https://github.com/AsuraAce/ambit/commit/5e82a8470bb16cfc872efe79ea81288a6bb68314))


### Performance Improvements

* **invoke:** build a never-prepared user's caches faster ([#566](https://github.com/AsuraAce/ambit/issues/566)) ([fbddb1e](https://github.com/AsuraAce/ambit/commit/fbddb1edf489b697e56b9e58e449535846d05c92))
* **invoke:** repair a never-prepared user's source facts faster ([#571](https://github.com/AsuraAce/ambit/issues/571)) ([7e2e78f](https://github.com/AsuraAce/ambit/commit/7e2e78f7d06655856f0f2bbc86e208e755d88ec6))
* **invoke:** show the gallery at once for a single InvokeAI user while the cache repairs ([#543](https://github.com/AsuraAce/ambit/issues/543)) ([c8fa5ca](https://github.com/AsuraAce/ambit/commit/c8fa5cac39de5aa511064a9fc1114f2f179dd9d1))
* **invoke:** stop superseded cache work when switching InvokeAI users ([#550](https://github.com/AsuraAce/ambit/issues/550)) ([d012fb7](https://github.com/AsuraAce/ambit/commit/d012fb7999b0c70146994511432c7229c76a085e))
* **invoke:** switch back to a prepared InvokeAI user in seconds ([#564](https://github.com/AsuraAce/ambit/issues/564)) ([726467b](https://github.com/AsuraAce/ambit/commit/726467beabae422201c9879cc700af755b65f178))

## [0.15.0](https://github.com/AsuraAce/ambit/compare/v0.14.2...v0.15.0) (2026-11-19)


### Features

* **ui:** show resource folder removal in the Activity Dock ([#481](https://github.com/AsuraAce/ambit/issues/481)) ([707a25f](https://github.com/AsuraAce/ambit/commit/707a25f32462074f3ff643de070f9bbd74934f9f))


### Bug Fixes

* **comfyui:** show the typed request when a MOSS reference image feeds the enhancer ([#505](https://github.com/AsuraAce/ambit/issues/505)) ([e5c6358](https://github.com/AsuraAce/ambit/commit/e5c63580576079e322eb7c3f37510469e4e27275))
* **import:** name videos in the video import activity message ([#499](https://github.com/AsuraAce/ambit/issues/499)) ([d24dadd](https://github.com/AsuraAce/ambit/commit/d24daddd8d15cb4b7421d0d0bfd51605c68a7b15)), closes [#429](https://github.com/AsuraAce/ambit/issues/429)
* **library:** roll back only the field a failed action changed ([#500](https://github.com/AsuraAce/ambit/issues/500)) ([1a6fd8b](https://github.com/AsuraAce/ambit/commit/1a6fd8b3393533e1cff2168acc9829c4df96e5af))
* **library:** select the cards as drawn and keep small imports out of other views ([#475](https://github.com/AsuraAce/ambit/issues/475)) ([b7e88dd](https://github.com/AsuraAce/ambit/commit/b7e88dd489ab1dd0cd73b47be5d4e750291a17c6))
* **library:** show a load error for a failed first page and roll back only touched images ([#490](https://github.com/AsuraAce/ambit/issues/490)) ([c112d73](https://github.com/AsuraAce/ambit/commit/c112d7327e9a44ae81bc7dc3b4829478cacd395b))
* **library:** show the skeleton, not the previous view, when a collection opens ([#482](https://github.com/AsuraAce/ambit/issues/482)) ([3506248](https://github.com/AsuraAce/ambit/commit/3506248266eb6f536a53951944b5d9e5e5dd6d3e))
* **library:** sort-aware import prepend and no selection against a kept previous view ([#489](https://github.com/AsuraAce/ambit/issues/489)) ([653d292](https://github.com/AsuraAce/ambit/commit/653d2921a9b89f3e5446293e6bc0611e3756608c))
* **privacy:** end the privacy gate with a load error when the first page fails ([#502](https://github.com/AsuraAce/ambit/issues/502)) ([0e14d98](https://github.com/AsuraAce/ambit/commit/0e14d9869e3857bb6b0d906b4be6389935320b77))
* **settings:** show folder removal progress and backend errors ([#473](https://github.com/AsuraAce/ambit/issues/473)) ([0155d40](https://github.com/AsuraAce/ambit/commit/0155d40f47dec858a8e77ae3d1e57fc6e7eab470))
* **viewer:** read record-shaped models through readModelName ([#495](https://github.com/AsuraAce/ambit/issues/495)) ([ef9dc9d](https://github.com/AsuraAce/ambit/commit/ef9dc9dfdb9ef7b3cf41d4cd4fe84ffb6bcc5b27))

## [0.14.2](https://github.com/AsuraAce/ambit/compare/v0.14.1...v0.14.2) (2026-11-18)


### Bug Fixes

* **comfyui:** show the typed request behind MOSS-Image's prompt enhancer ([#454](https://github.com/AsuraAce/ambit/issues/454)) ([428775f](https://github.com/AsuraAce/ambit/commit/428775f2e096bdf9615c9def3ecd011f1a8169d2))
* **db:** check image scope by row so masks and other writes stop locking the library ([#465](https://github.com/AsuraAce/ambit/issues/465)) ([c8f0cfc](https://github.com/AsuraAce/ambit/commit/c8f0cfc6276f4c4dc8c665f5fbfaea75f1fe7539)), closes [#463](https://github.com/AsuraAce/ambit/issues/463)
* **db:** stage facet rebuilds so background work stops locking out user writes ([#467](https://github.com/AsuraAce/ambit/issues/467)) ([f81b02c](https://github.com/AsuraAce/ambit/commit/f81b02cf060de511354d1c78cb44f4305304bad5))
* **db:** stop folder removal and scoped writes from locking the library ([#471](https://github.com/AsuraAce/ambit/issues/471)) ([6214a01](https://github.com/AsuraAce/ambit/commit/6214a01be4fb1ebe31792b8a751feac8a4da4127)), closes [#469](https://github.com/AsuraAce/ambit/issues/469) [#466](https://github.com/AsuraAce/ambit/issues/466)
* **library:** keep favorites and pins saving while background work holds the database ([#460](https://github.com/AsuraAce/ambit/issues/460)) ([703c6a7](https://github.com/AsuraAce/ambit/commit/703c6a7bfa9d9305cfd92d905e9f0d99138746aa))
* **viewer:** open the clicked image, not the one at its grid position ([#459](https://github.com/AsuraAce/ambit/issues/459)) ([78177aa](https://github.com/AsuraAce/ambit/commit/78177aa94971ade5b0db6ac36e5d4a66f1910b9a)), closes [#456](https://github.com/AsuraAce/ambit/issues/456)

## [0.14.1](https://github.com/AsuraAce/ambit/compare/v0.14.0...v0.14.1) (2026-11-16)


### Bug Fixes

* **deps:** clear npm and Rust dependency advisories ([#328](https://github.com/AsuraAce/ambit/issues/328)) ([06a2e23](https://github.com/AsuraAce/ambit/commit/06a2e2333ddda22db7a3cdbd65434ab070b1bb53))
* **deps:** clear RustSEC advisories for openssl and libsqlite3-sys ([#366](https://github.com/AsuraAce/ambit/issues/366)) ([e3326bf](https://github.com/AsuraAce/ambit/commit/e3326bf07d87c7107ed28ee0bf900afde02c3e28))
* **invoke:** integrate explicit InvokeAI setup onto v0.14.0 ([#331](https://github.com/AsuraAce/ambit/issues/331)) ([d5420a8](https://github.com/AsuraAce/ambit/commit/d5420a822f05755e360988470bf6f4350c985ac2))
* **invoke:** open the InvokeAI source database read-only ([#386](https://github.com/AsuraAce/ambit/issues/386)) ([395377b](https://github.com/AsuraAce/ambit/commit/395377b10ea270bf0a959c7cd4d5c631e5610e6f))
* **security:** allow Tauri IPC in production CSP ([#369](https://github.com/AsuraAce/ambit/issues/369)) ([1a9564c](https://github.com/AsuraAce/ambit/commit/1a9564ccfb059e49e46264838c0a6fc245a048c8))
* **security:** check filesystem scope in list_invokeai_images ([#385](https://github.com/AsuraAce/ambit/issues/385)) ([7704246](https://github.com/AsuraAce/ambit/commit/770424663f57a132c699f52555ac8307d3a611dd)), closes [#382](https://github.com/AsuraAce/ambit/issues/382)
* **security:** check filesystem scope in path-taking commands ([#402](https://github.com/AsuraAce/ambit/issues/402)) ([7da18f8](https://github.com/AsuraAce/ambit/commit/7da18f8ae7fa80322e506e4e61bf4c0b03bdea77))
* **security:** grant library folders only inside recorded grants ([#423](https://github.com/AsuraAce/ambit/issues/423)) ([2e195b5](https://github.com/AsuraAce/ambit/commit/2e195b5afb6dab7a6cf559f2015454978c70497e))
* **security:** grant library paths through a Rust-owned registry ([#419](https://github.com/AsuraAce/ambit/issues/419)) ([db309ef](https://github.com/AsuraAce/ambit/commit/db309ef002a71bc60ba550a2aabb4babc435eff4))
* **security:** keep library folders out of the webview's fs-plugin scope ([#427](https://github.com/AsuraAce/ambit/issues/427)) ([73621fb](https://github.com/AsuraAce/ambit/commit/73621fbb8a5214794ffc5d5bf8bc5076a31b9709))
* **security:** restrict the SQL plugin to Ambit's library database ([#396](https://github.com/AsuraAce/ambit/issues/396)) ([8543b26](https://github.com/AsuraAce/ambit/commit/8543b2627da80c95ce67d3e3ea2ee27a04613929))
* **security:** restrict the thumbnail optimizer to Ambit's thumbnail folder ([#414](https://github.com/AsuraAce/ambit/issues/414)) ([de7c7ba](https://github.com/AsuraAce/ambit/commit/de7c7baaf7998b0d15dd0ef75dff4b14d527ce9e))
* show model names and hashes from nested metadata records ([#420](https://github.com/AsuraAce/ambit/issues/420)) ([d33b710](https://github.com/AsuraAce/ambit/commit/d33b710748a825b6a7c556a7c6482ff9c418d8aa))


### Performance Improvements

* **startup:** cheap counts off the first page, and exit that stops long reads ([#438](https://github.com/AsuraAce/ambit/issues/438)) ([9d9dd0d](https://github.com/AsuraAce/ambit/commit/9d9dd0d38b841be1a8754c0076a18ec79a69b634))
* **startup:** show the library within seconds after an import ([#431](https://github.com/AsuraAce/ambit/issues/431)) ([0862274](https://github.com/AsuraAce/ambit/commit/0862274fbc87d756939b5afc4ccc08e180ce07ca))

## [0.14.0](https://github.com/AsuraAce/ambit/compare/v0.13.3...v0.14.0) (2026-10-08)


### Features

* **photography:** add EXIF photo support and unified library scopes ([#324](https://github.com/AsuraAce/ambit/issues/324)) ([4e0614b](https://github.com/AsuraAce/ambit/commit/4e0614bb71f4f91288a5084ce791ce65737b42d4))

## [0.13.3](https://github.com/AsuraAce/ambit/compare/v0.13.2...v0.13.3) (2026-09-07)


### Performance Improvements

* **startup:** open the safe gallery before collection counts finish ([#317](https://github.com/AsuraAce/ambit/issues/317)) ([cf10378](https://github.com/AsuraAce/ambit/commit/cf10378522019a1ede0c31322f0c96e3cdbf3b8b))

## [0.13.2](https://github.com/AsuraAce/ambit/compare/v0.13.1...v0.13.2) (2026-09-06)


### Performance Improvements

* keep maintenance counts on compact scoped indexes ([#313](https://github.com/AsuraAce/ambit/issues/313)) ([38171c5](https://github.com/AsuraAce/ambit/commit/38171c5b28b3657df70331b141df9b8721912937))

## [0.13.1](https://github.com/AsuraAce/ambit/compare/v0.13.0...v0.13.1) (2026-09-06)


### Bug Fixes

* **collections:** preserve recently updated order ([#305](https://github.com/AsuraAce/ambit/issues/305)) ([cbbd3ff](https://github.com/AsuraAce/ambit/commit/cbbd3ffdd7aff32e70928ce97d53519cde56667e))
* reduce Removed listing metadata payload while preserving privacy ([#309](https://github.com/AsuraAce/ambit/issues/309)) ([d96c532](https://github.com/AsuraAce/ambit/commit/d96c5325f62bb8a54b760c384597c71be6716b5a))
* **thumbnails:** repair and consolidate thumbnail processing ([#307](https://github.com/AsuraAce/ambit/issues/307)) ([20cd239](https://github.com/AsuraAce/ambit/commit/20cd239018d290d3b72fa486701a884f61898bb0))

## [0.13.0](https://github.com/AsuraAce/ambit/compare/v0.12.2...v0.13.0) (2026-09-01)


### Features

* **invoke:** preserve local sync ownership and overrides ([#299](https://github.com/AsuraAce/ambit/issues/299)) ([621fb74](https://github.com/AsuraAce/ambit/commit/621fb74e882d48db1d395514cdef95b9e1a4a74b))


### Bug Fixes

* **release:** isolate title-check event concurrency ([#303](https://github.com/AsuraAce/ambit/issues/303)) ([b43bc61](https://github.com/AsuraAce/ambit/commit/b43bc61cc3cb08290253f2c9c6f3d46b417e21a7))
* **thumbnails:** make smart optimization fast and resilient ([#301](https://github.com/AsuraAce/ambit/issues/301)) ([14b017c](https://github.com/AsuraAce/ambit/commit/14b017cbb84405e854eda9e9f4128f9f57378f26))
* **ui:** polish viewer and settings interactions ([#302](https://github.com/AsuraAce/ambit/issues/302)) ([90abfaa](https://github.com/AsuraAce/ambit/commit/90abfaa44aa17ed0aa0c1291663ab94d5679b31f))

## [0.12.2](https://github.com/AsuraAce/ambit/compare/v0.12.1...v0.12.2) (2026-08-30)


### Bug Fixes

* **release:** forward updater verification tag ([#295](https://github.com/AsuraAce/ambit/issues/295)) ([37f23bd](https://github.com/AsuraAce/ambit/commit/37f23bdef7e61399b7e530adb24903055a69c533))

## [0.12.1](https://github.com/AsuraAce/ambit/compare/v0.12.0...v0.12.1) (2026-08-29)


### Bug Fixes

* **updater:** improve diagnostics and published release verification ([#293](https://github.com/AsuraAce/ambit/issues/293)) ([a80cd5a](https://github.com/AsuraAce/ambit/commit/a80cd5a922651cc62cf5aa13aa6e7b6d9f101b4c))

## [0.12.0](https://github.com/AsuraAce/ambit/compare/v0.11.1...v0.12.0) (2026-08-28)


### Features

* **ui:** align light theme and semantic colors ([#291](https://github.com/AsuraAce/ambit/issues/291)) ([b4de9a8](https://github.com/AsuraAce/ambit/commit/b4de9a8e0a93b7b75d4c1e413d5fc27a15303d0a))

## [0.11.1](https://github.com/AsuraAce/ambit/compare/v0.11.0...v0.11.1) (2026-08-27)


### Bug Fixes

* **invokeai:** harden owner-scoped library switching ([#288](https://github.com/AsuraAce/ambit/issues/288)) ([07b0c30](https://github.com/AsuraAce/ambit/commit/07b0c3074150246711518a74879a1fb0ec206685))

## [0.11.0](https://github.com/AsuraAce/ambit/compare/v0.10.0...v0.11.0) (2026-08-20)


### Features

* add ComfyUI parser support workflow ([#275](https://github.com/AsuraAce/ambit/issues/275)) ([986422f](https://github.com/AsuraAce/ambit/commit/986422f6078ce478a40eb4236d4ca0c18d5226a6))
* add foundational video library support ([#282](https://github.com/AsuraAce/ambit/issues/282)) ([f253fb2](https://github.com/AsuraAce/ambit/commit/f253fb2d82037d8cccff0f243d74510087f30df7))
* expand ComfyUI support diagnostics and replay tooling ([#281](https://github.com/AsuraAce/ambit/issues/281)) ([7839500](https://github.com/AsuraAce/ambit/commit/783950005a923b52169cb437bf1cfe8046b05f54))
* inspect normalized ComfyUI workflow subgraphs ([#278](https://github.com/AsuraAce/ambit/issues/278)) ([f9a216a](https://github.com/AsuraAce/ambit/commit/f9a216ad196a5cf1c118daee4f9197ac96b502f6))


### Bug Fixes

* **deps:** unblock release dependency audits ([#285](https://github.com/AsuraAce/ambit/issues/285)) ([01b8ef8](https://github.com/AsuraAce/ambit/commit/01b8ef8b361b0cf41e4088279e1f8dc8efd45ca5))
* harden image removal lifecycle ([#277](https://github.com/AsuraAce/ambit/issues/277)) ([d22fe4b](https://github.com/AsuraAce/ambit/commit/d22fe4b9c19463e304454aca695c71f6c4c52003))

## [0.10.0](https://github.com/AsuraAce/ambit/compare/v0.9.1...v0.10.0) (2026-08-03)


### Features

* expand and harden ComfyUI metadata extraction ([28db2dc](https://github.com/AsuraAce/ambit/commit/28db2dccba6e667df56d1b0a5c982aeb6787b682))
* **invokeai:** add owner-aware assets and metadata ([#267](https://github.com/AsuraAce/ambit/issues/267)) ([2cb0cbe](https://github.com/AsuraAce/ambit/commit/2cb0cbeffe77b5fad36a250befadc38f172a986a))


### Bug Fixes

* **release:** keep generated versions consistent ([181735c](https://github.com/AsuraAce/ambit/commit/181735cf1a704b9a5e8ae75f004f88655ad4c9a4))

## [0.9.1](https://github.com/AsuraAce/ambit/compare/v0.9.0...v0.9.1) (2026-07-27)


### Bug Fixes

* recover prompts from maintenance viewer ([#260](https://github.com/AsuraAce/ambit/issues/260)) ([8838489](https://github.com/AsuraAce/ambit/commit/8838489be0df4ce62a82a6b7b95acc536770a9c7))

## [0.9.0](https://github.com/AsuraAce/ambit/compare/v0.8.0...v0.9.0) (2026-07-22)


### Features

* add capture mode for clean recordings ([#231](https://github.com/AsuraAce/ambit/issues/231)) ([7cd1f6e](https://github.com/AsuraAce/ambit/commit/7cd1f6ea848400b629000e9bc161387c29146e89))
* add comfyui ideogram scheduler coverage ([#253](https://github.com/AsuraAce/ambit/issues/253)) ([acf5254](https://github.com/AsuraAce/ambit/commit/acf52549408aeb4bf8f78660bdad0f5ebc335a56))
* add state-aware onboarding landing ([#232](https://github.com/AsuraAce/ambit/issues/232)) ([4073f32](https://github.com/AsuraAce/ambit/commit/4073f3204e0fb009704b8bbef50ecc6727b8e5d6))
* expand comfyui catalog metadata coverage ([#200](https://github.com/AsuraAce/ambit/issues/200)) ([101737c](https://github.com/AsuraAce/ambit/commit/101737cac34cd8eb675c589be4e04adc92e83c81))
* expand comfyui guidance and scheduler coverage ([#211](https://github.com/AsuraAce/ambit/issues/211)) ([5c3380b](https://github.com/AsuraAce/ambit/commit/5c3380bdfb8128249b3e0768c01a9f28cd1232ff))
* expand comfyui transform and resource coverage ([#203](https://github.com/AsuraAce/ambit/issues/203)) ([08cd0f8](https://github.com/AsuraAce/ambit/commit/08cd0f8a25fa91625d3c1fb90e51987f8cdf1fbb))
* improve hotkey ownership and coverage ([#227](https://github.com/AsuraAce/ambit/issues/227)) ([252535a](https://github.com/AsuraAce/ambit/commit/252535a47caaeed24a0ee93398bb80fbeed2a003))
* improve navbar search navigation ([#224](https://github.com/AsuraAce/ambit/issues/224)) ([2b69355](https://github.com/AsuraAce/ambit/commit/2b69355d232f1b02c2e04703875464e68ada933f))
* **library:** neutralize selection action colors ([#241](https://github.com/AsuraAce/ambit/issues/241)) ([c893d53](https://github.com/AsuraAce/ambit/commit/c893d53a0f26d021e910fcb5567a1f6c4b046d58))
* make duplicate cleanup exact-only ([#238](https://github.com/AsuraAce/ambit/issues/238)) ([41f04b8](https://github.com/AsuraAce/ambit/commit/41f04b81fee3c3a2e52f7750223fc4155f4a979c))
* **release:** add metadata refresh notice ([#198](https://github.com/AsuraAce/ambit/issues/198)) ([f0c4515](https://github.com/AsuraAce/ambit/commit/f0c4515023e3441ab803cfa22c37552315d8a369))
* **search:** use hybrid search triggers ([#239](https://github.com/AsuraAce/ambit/issues/239)) ([35cb26d](https://github.com/AsuraAce/ambit/commit/35cb26dae63c6eeb84cf25a3a11b62fcc00297c7))
* support deterministic comfyui string transforms ([#215](https://github.com/AsuraAce/ambit/issues/215)) ([e2de2b6](https://github.com/AsuraAce/ambit/commit/e2de2b61175ac8ebc9df8971de8b11e8682b9f0b))
* **ui:** standardize accessible tooltips ([#213](https://github.com/AsuraAce/ambit/issues/213)) ([81ef3c1](https://github.com/AsuraAce/ambit/commit/81ef3c146273ebf12a277229093c5615d1845db6))


### Bug Fixes

* clarify active filter state ([#225](https://github.com/AsuraAce/ambit/issues/225)) ([73cb6be](https://github.com/AsuraAce/ambit/commit/73cb6be2aff13d0231e4861dd8b1be896eb1f234))
* enforce comfyui prompt authority ([#212](https://github.com/AsuraAce/ambit/issues/212)) ([0e8a2b4](https://github.com/AsuraAce/ambit/commit/0e8a2b475b1d7c2f3e74fdcf03dd960bf4642891))
* extract comfyui custom edit conditioning ([#222](https://github.com/AsuraAce/ambit/issues/222)) ([fa7d14e](https://github.com/AsuraAce/ambit/commit/fa7d14ed5ee58f2a3791e3aaa593fab4c594b0f5))
* extract comfyui dual model guider metadata ([#252](https://github.com/AsuraAce/ambit/issues/252)) ([4587a75](https://github.com/AsuraAce/ambit/commit/4587a7562e7586fb4ff30132d2fb6f48f5dd3dbc))
* extract comfyui model patch controlnets ([#233](https://github.com/AsuraAce/ambit/issues/233)) ([81f0271](https://github.com/AsuraAce/ambit/commit/81f02715850e9588e1479de60ab654c30d05b364))
* extract connected comfyui sampler custom metadata ([#216](https://github.com/AsuraAce/ambit/issues/216)) ([521028d](https://github.com/AsuraAce/ambit/commit/521028de11c54321b41e845b851331bba7457b0f))
* harden privacy persistence and fail closed ([#217](https://github.com/AsuraAce/ambit/issues/217)) ([1f7374b](https://github.com/AsuraAce/ambit/commit/1f7374b9ee8d58eed47b762384ae1999640cdf71))
* **import:** always show import options ([#201](https://github.com/AsuraAce/ambit/issues/201)) ([c116ca6](https://github.com/AsuraAce/ambit/commit/c116ca69fc0b8f4f79673e83db67c2634b528d08))
* improve active filter label layout ([#235](https://github.com/AsuraAce/ambit/issues/235)) ([559480a](https://github.com/AsuraAce/ambit/commit/559480acc91747af2c7bafce2a9f5fad94851e66))
* make viewer collection membership reliable ([#221](https://github.com/AsuraAce/ambit/issues/221)) ([54bc0f2](https://github.com/AsuraAce/ambit/commit/54bc0f2ad89e87db89401e1e3aab75594453bdb2))
* persist smart collection counts ([#229](https://github.com/AsuraAce/ambit/issues/229)) ([6493e5d](https://github.com/AsuraAce/ambit/commit/6493e5d41d438c8aeab24f3d159f6b97f5bd1283))
* preserve comfyui generation path ancestry ([#236](https://github.com/AsuraAce/ambit/issues/236)) ([faf76c7](https://github.com/AsuraAce/ambit/commit/faf76c7fd1ed577beddf0b218bb1d9eae38dd7b4))
* preserve comfyui source output slots ([#240](https://github.com/AsuraAce/ambit/issues/240)) ([c66aeca](https://github.com/AsuraAce/ambit/commit/c66aeca2019a29d3b6f05f94107847de87201013))
* preserve native copy shortcut ([#218](https://github.com/AsuraAce/ambit/issues/218)) ([a6c288d](https://github.com/AsuraAce/ambit/commit/a6c288d5aed25eb601a8ba8dd9a3fa0862e62c31))
* preserve smart collection thumbnails ([#220](https://github.com/AsuraAce/ambit/issues/220)) ([4c79ba7](https://github.com/AsuraAce/ambit/commit/4c79ba7808f6b1b4306f4ace31b626c2988f677b))
* resolve comfyui custom combo outputs ([#242](https://github.com/AsuraAce/ambit/issues/242)) ([7d50a03](https://github.com/AsuraAce/ambit/commit/7d50a0315e085b63012d3ae77288c0592f5b9729))
* resolve deterministic comfyui json numbers ([#251](https://github.com/AsuraAce/ambit/issues/251)) ([1945152](https://github.com/AsuraAce/ambit/commit/19451521f7ee0c3925e32d6c433a2bd301f56ce6))
* restore average step statistics ([#223](https://github.com/AsuraAce/ambit/issues/223)) ([bdb4a56](https://github.com/AsuraAce/ambit/commit/bdb4a568b232bda987231c5db7a83c379a36ae0d))
* **search:** preserve pending results and compact syntax ([#234](https://github.com/AsuraAce/ambit/issues/234)) ([6d41341](https://github.com/AsuraAce/ambit/commit/6d413415afbde4504268408a5e8f731212b42446))
* stabilize maintenance tab loading ([#243](https://github.com/AsuraAce/ambit/issues/243)) ([e23e838](https://github.com/AsuraAce/ambit/commit/e23e838bea882b8e633688acada37371dd22ecd8))
* stabilize search transitions and prompt masking controls ([#255](https://github.com/AsuraAce/ambit/issues/255)) ([b3dd6c4](https://github.com/AsuraAce/ambit/commit/b3dd6c4f190354eab005db0b6496be586dfd18bf))
* trace comfyui split sigma schedulers ([#244](https://github.com/AsuraAce/ambit/issues/244)) ([3c83608](https://github.com/AsuraAce/ambit/commit/3c83608d136026fcb4bef0b3e047df518aa203a7))
* **ui:** use neutral search examples ([#219](https://github.com/AsuraAce/ambit/issues/219)) ([2d45a57](https://github.com/AsuraAce/ambit/commit/2d45a575836243720457c5038b406749227515b1))

## [0.8.0](https://github.com/AsuraAce/ambit/compare/v0.7.0...v0.8.0) (2026-07-11)


### Features

* add official ComfyUI template coverage manifest ([#196](https://github.com/AsuraAce/ambit/issues/196)) ([8149582](https://github.com/AsuraAce/ambit/commit/81495826a701cd0dde50d742ee5bc73eccf47f8a))
* **onboarding:** improve setup flow and accessibility ([#197](https://github.com/AsuraAce/ambit/issues/197)) ([c0614e0](https://github.com/AsuraAce/ambit/commit/c0614e0188f638b91988d0e28e04b621abc7f1d0))
* **updater:** show release notes in update dialog ([#193](https://github.com/AsuraAce/ambit/issues/193)) ([e68e0cc](https://github.com/AsuraAce/ambit/commit/e68e0cc3d5040cd9a643259ee54c8165db2f1b65))


### Bug Fixes

* harden ComfyUI metadata graph extraction ([#194](https://github.com/AsuraAce/ambit/issues/194)) ([e76e05a](https://github.com/AsuraAce/ambit/commit/e76e05a353bdd0b97c441e0183eeebd75cc2b7a1))
* **metadata:** decode EXIF user comments robustly ([#195](https://github.com/AsuraAce/ambit/issues/195)) ([8172644](https://github.com/AsuraAce/ambit/commit/81726449358c9d702780bb04319d69f530168753))

  Thanks to [@SifeYassine](https://github.com/SifeYassine) for reporting the issue and sharing the diagnostic insight that led to this fix.
* stabilize targeted import ordering ([#191](https://github.com/AsuraAce/ambit/issues/191)) ([4975b85](https://github.com/AsuraAce/ambit/commit/4975b85f7d72a7206696697cae453c98e843a6fb))

## [0.7.0](https://github.com/AsuraAce/ambit/compare/v0.6.4...v0.7.0) (2026-07-10)


### Features

* add ComfyUI parser diagnostics ([#188](https://github.com/AsuraAce/ambit/issues/188)) ([d450999](https://github.com/AsuraAce/ambit/commit/d450999effcef0543270b9d1fb4e04a4eb36006d))
* improve comfyui metadata reliability ([#187](https://github.com/AsuraAce/ambit/issues/187)) ([aa61601](https://github.com/AsuraAce/ambit/commit/aa616010ce2f1f6e9abf99ca6c1a1d9024624e38))


### Bug Fixes

* **deps:** update crossbeam-epoch ([#190](https://github.com/AsuraAce/ambit/issues/190)) ([2997fc6](https://github.com/AsuraAce/ambit/commit/2997fc6e66969075e6f6709363da8c099f31e840))
* improve ComfyUI metadata format parity ([#189](https://github.com/AsuraAce/ambit/issues/189)) ([02aae34](https://github.com/AsuraAce/ambit/commit/02aae3454773e70aac38c5d7b39cdad1a9950861))
* improve runtime logging diagnostics ([#181](https://github.com/AsuraAce/ambit/issues/181)) ([4ad2cdb](https://github.com/AsuraAce/ambit/commit/4ad2cdb2ad02a91bcae09e9d72877ab5e80b60ff))
* improve support log diagnostics ([#185](https://github.com/AsuraAce/ambit/issues/185)) ([653c436](https://github.com/AsuraAce/ambit/commit/653c436ff3f13592531e4229412e926de5b9967d))
* parse embedded metadata in jpeg and webp ([#179](https://github.com/AsuraAce/ambit/issues/179)) ([3f2a3b6](https://github.com/AsuraAce/ambit/commit/3f2a3b604ac095dae6464a79ebf148dfadb9f691))
* prevent startup maintenance flicker ([#177](https://github.com/AsuraAce/ambit/issues/177)) ([a79c43b](https://github.com/AsuraAce/ambit/commit/a79c43be44dd63cc2cfe830d6af2aeb72ad60fef))

## [0.6.4](https://github.com/AsuraAce/ambit/compare/v0.6.3...v0.6.4) (2026-06-30)


### Bug Fixes

* bound PNG metadata parsing budgets ([#163](https://github.com/AsuraAce/ambit/issues/163)) ([9950c65](https://github.com/AsuraAce/ambit/commit/9950c65573b79ea0fba73729a36e7c3bfa3688f3))
* bound resource metadata scanning ([#162](https://github.com/AsuraAce/ambit/issues/162)) ([3a8c6d8](https://github.com/AsuraAce/ambit/commit/3a8c6d8f21ddc02567870b7610a2fd6b7d0ce2d2))
* enforce local file boundaries ([#157](https://github.com/AsuraAce/ambit/issues/157)) ([ea2ab30](https://github.com/AsuraAce/ambit/commit/ea2ab30bfafc7ecbee22b91eec38b6a9ef353376))
* harden civitai cache hash import ([#161](https://github.com/AsuraAce/ambit/issues/161)) ([0f48a81](https://github.com/AsuraAce/ambit/commit/0f48a817a8fd7b4dc4208357db477451f5c651a5))
* harden jpeg segment parsing ([#159](https://github.com/AsuraAce/ambit/issues/159)) ([6243eaa](https://github.com/AsuraAce/ambit/commit/6243eaab7065c97437bcfd34d6acb4c8958e8210))
* harden release provenance checks ([#156](https://github.com/AsuraAce/ambit/issues/156)) ([760eea9](https://github.com/AsuraAce/ambit/commit/760eea9424ce165db1f63ee87e30a4a52a4304ee))
* parameterize image pagination cursors ([#158](https://github.com/AsuraAce/ambit/issues/158)) ([b318cea](https://github.com/AsuraAce/ambit/commit/b318ceae6b1befb74292658ac48fd4ee75d03978))
* store library database in local appdata ([#155](https://github.com/AsuraAce/ambit/issues/155)) ([e786b86](https://github.com/AsuraAce/ambit/commit/e786b8624573e4439036f7e5e395a50e0251137e))

## [0.6.3](https://github.com/AsuraAce/ambit/compare/v0.6.2...v0.6.3) (2026-06-23)


### Bug Fixes

* correct resource asset inventory ([#146](https://github.com/AsuraAce/ambit/issues/146)) ([8521e7a](https://github.com/AsuraAce/ambit/commit/8521e7a9ac1d5ecabf68d0fd1a6dbcf07b9687f5))

## [0.6.2](https://github.com/AsuraAce/ambit/compare/v0.6.1...v0.6.2) (2026-06-20)


### Bug Fixes

* refresh canonical resource facets after reparse ([#144](https://github.com/AsuraAce/ambit/issues/144)) ([bb4987a](https://github.com/AsuraAce/ambit/commit/bb4987aa59173681f8c372e4842563d2707e89bb))

## [0.6.1](https://github.com/AsuraAce/ambit/compare/v0.6.0...v0.6.1) (2026-06-17)


### Bug Fixes

* clarify startup background activity ([#143](https://github.com/AsuraAce/ambit/issues/143)) ([fe8a95c](https://github.com/AsuraAce/ambit/commit/fe8a95cd49d2c1d05c66d1d72cb3905edbcb1b40))
* preserve truthful nullable seed metadata ([#141](https://github.com/AsuraAce/ambit/issues/141)) ([50819d4](https://github.com/AsuraAce/ambit/commit/50819d4b38bb4e3c8ff002743d1b470235d1e00b))

## [0.6.0](https://github.com/AsuraAce/ambit/compare/v0.5.0...v0.6.0) (2026-06-12)


### Features

* improve image viewer like and pin feedback ([#113](https://github.com/AsuraAce/ambit/issues/113)) ([2d7d0cd](https://github.com/AsuraAce/ambit/commit/2d7d0cd5ff5a80a30fe526b1b6c139106ed1c091))
* persist dynamic collection thumbnails ([#103](https://github.com/AsuraAce/ambit/issues/103)) ([31a3bff](https://github.com/AsuraAce/ambit/commit/31a3bfffbbab9f778ed7e9ef4d4c8f780b02512f))
* persist gallery layout mode ([#114](https://github.com/AsuraAce/ambit/issues/114)) ([4eddb72](https://github.com/AsuraAce/ambit/commit/4eddb72753adb174e7af1a9f051a94350459c306))
* **settings:** harden production and maintenance surfaces ([#128](https://github.com/AsuraAce/ambit/issues/128)) ([9396371](https://github.com/AsuraAce/ambit/commit/9396371f1a23212a3eed6ca79e505f1993c52a2e))


### Bug Fixes

* clean up resource asset discovery ([#133](https://github.com/AsuraAce/ambit/issues/133)) ([b447164](https://github.com/AsuraAce/ambit/commit/b4471646bf38a52ed855af8c79dc0c2b1a91061c))
* correct match any facet drilldown ([#127](https://github.com/AsuraAce/ambit/issues/127)) ([f361763](https://github.com/AsuraAce/ambit/commit/f3617639cf753e6362e6f377f041b59f4b1f2d1f))
* correct statistics queries and progressive loading ([#107](https://github.com/AsuraAce/ambit/issues/107)) ([68ffd72](https://github.com/AsuraAce/ambit/commit/68ffd7256b424819adca1919590fa96ce878d673))
* **deps:** block keyring major dependabot upgrades ([#95](https://github.com/AsuraAce/ambit/issues/95)) ([7510804](https://github.com/AsuraAce/ambit/commit/75108042703faaf5ab7da58b484d221fc3ecf08c))
* harden idle background work cleanup ([#121](https://github.com/AsuraAce/ambit/issues/121)) ([d1fdf17](https://github.com/AsuraAce/ambit/commit/d1fdf172d6d23119a1db7f41b7d12ccc79e2efdc))
* prefer nsis updater releases ([#61](https://github.com/AsuraAce/ambit/issues/61)) ([af82669](https://github.com/AsuraAce/ambit/commit/af8266944a5fa7bfaaef53a0a671bea636141d40))
* preserve optimistic pin cache ordering ([#115](https://github.com/AsuraAce/ambit/issues/115)) ([3941ec4](https://github.com/AsuraAce/ambit/commit/3941ec498c0031a0dd3158c69d608466d1313aa3))
* prevent stale collection refresh overwrites ([#75](https://github.com/AsuraAce/ambit/issues/75)) ([a009fe9](https://github.com/AsuraAce/ambit/commit/a009fe97fa5d1574a795f547e33b90becf65b5bb))
* remove ai studio project links ([#104](https://github.com/AsuraAce/ambit/issues/104)) ([bb8e2e7](https://github.com/AsuraAce/ambit/commit/bb8e2e752e37352c441c97f415ba114062979741))
* repair InvokeAI nested image paths ([#111](https://github.com/AsuraAce/ambit/issues/111)) ([3e79241](https://github.com/AsuraAce/ambit/commit/3e792419a055bb437d0a11fbd55718df617ceab2))
* replace readme banner asset ([#105](https://github.com/AsuraAce/ambit/issues/105)) ([93b0ab2](https://github.com/AsuraAce/ambit/commit/93b0ab27436edba9b0c50f1014dfd737f84806e2))
* restore production app build with Tailwind v4 ([#123](https://github.com/AsuraAce/ambit/issues/123)) ([b43cb2e](https://github.com/AsuraAce/ambit/commit/b43cb2e1199e31b319670cd05b4d53881bfe5aa7))
* restore Tailwind v4 default utilities ([#124](https://github.com/AsuraAce/ambit/issues/124)) ([7f4331d](https://github.com/AsuraAce/ambit/commit/7f4331d1343387622064737e2582d81c82f035e0))
* simplify support modal copy ([#102](https://github.com/AsuraAce/ambit/issues/102)) ([9db16bc](https://github.com/AsuraAce/ambit/commit/9db16bcc3aa283ee04b954b076b374286e7e413f))
* speed collection thumbnail startup ([#112](https://github.com/AsuraAce/ambit/issues/112)) ([73d8f55](https://github.com/AsuraAce/ambit/commit/73d8f556cafef3fe1e9b85ac06d3edb352ef3c28))
* stabilize integration import cancellation ([#60](https://github.com/AsuraAce/ambit/issues/60)) ([6485503](https://github.com/AsuraAce/ambit/commit/64855036bfba2cbff7a95e52f4a1a66d36b88d4a))
* stabilize live watch sync feedback ([#122](https://github.com/AsuraAce/ambit/issues/122)) ([ec2c84b](https://github.com/AsuraAce/ambit/commit/ec2c84bcc5ec28f4ca450bc68989c4422d06dc83))
* **timeline:** open clicked image after pin reordering ([#116](https://github.com/AsuraAce/ambit/issues/116)) ([e10f911](https://github.com/AsuraAce/ambit/commit/e10f911c2008f3fb2c65f97b262b3f25c4c2b11e))

## [0.5.0](https://github.com/AsuraAce/ambit/compare/v0.4.0...v0.5.0) (2026-05-14)


### Features

* add backend smart thumbnail optimizer ([#46](https://github.com/AsuraAce/ambit/issues/46)) ([47c9b21](https://github.com/AsuraAce/ambit/commit/47c9b21146eb40a75e1720cac00c94599f686b5e))
* add collection thumbnail hydration feedback ([#49](https://github.com/AsuraAce/ambit/issues/49)) ([e08086b](https://github.com/AsuraAce/ambit/commit/e08086bbf732624325a4a622de10d5712a866877))
* add cursor-anchored viewer zoom ([#43](https://github.com/AsuraAce/ambit/issues/43)) ([1c69e05](https://github.com/AsuraAce/ambit/commit/1c69e05a2b7af9a30074c25b5ff05894b5170ecb))
* highlight search terms in viewer ([#32](https://github.com/AsuraAce/ambit/issues/32)) ([bc44fda](https://github.com/AsuraAce/ambit/commit/bc44fdaa9d68d38550d8ce620db38a7f7b2f5e6e))


### Bug Fixes

* clean up startup logs and refreshes ([#40](https://github.com/AsuraAce/ambit/issues/40)) ([9442f2d](https://github.com/AsuraAce/ambit/commit/9442f2d1e905632a06f200b8f8d04fdb801c5b06))
* harden beta security surfaces ([#54](https://github.com/AsuraAce/ambit/issues/54)) ([981c13f](https://github.com/AsuraAce/ambit/commit/981c13fee497aea42c0d33186def077d01f68111))
* harden monitored folder catch-up imports ([#36](https://github.com/AsuraAce/ambit/issues/36)) ([325014b](https://github.com/AsuraAce/ambit/commit/325014b676d1289235af3eea2698f0b87c375479))
* harden os open path provenance ([#55](https://github.com/AsuraAce/ambit/issues/55)) ([0603d6b](https://github.com/AsuraAce/ambit/commit/0603d6bf25342003bc58f5a6f9d474ca0ece2f82))
* improve a1111 folder discovery ([#50](https://github.com/AsuraAce/ambit/issues/50)) ([55528ed](https://github.com/AsuraAce/ambit/commit/55528ed4cef1d95a3085cc722595856f381b7240))
* load older timeline results ([#42](https://github.com/AsuraAce/ambit/issues/42)) ([5d480fe](https://github.com/AsuraAce/ambit/commit/5d480fe5b07d2ef3786f35331d6ba09de6312a43))
* make tauri build non-interactive ([#29](https://github.com/AsuraAce/ambit/issues/29)) ([f0a4422](https://github.com/AsuraAce/ambit/commit/f0a44223f93bd474a366cf693bf273295905cc6e))
* make tauri build non-interactive ([#30](https://github.com/AsuraAce/ambit/issues/30)) ([7785692](https://github.com/AsuraAce/ambit/commit/778569243dc7fbab7c29db1e38b17818a8b195e1))
* repair hash resolution flow ([#41](https://github.com/AsuraAce/ambit/issues/41)) ([e9e4e81](https://github.com/AsuraAce/ambit/commit/e9e4e8168c3f227fd56625ba93a7088d2124c9bb))


### Performance Improvements

* incrementally refresh startup facets ([#39](https://github.com/AsuraAce/ambit/issues/39)) ([5cf3b58](https://github.com/AsuraAce/ambit/commit/5cf3b589c421e7b6c9b30621fc30c6d9e418777c))
* reduce gallery resource usage ([#28](https://github.com/AsuraAce/ambit/issues/28)) ([52d6646](https://github.com/AsuraAce/ambit/commit/52d6646f54353205ab13c21de6875229a1a6f765))

## [0.4.0](https://github.com/AsuraAce/ambit/compare/v0.3.0...v0.4.0) (2026-04-27)


### Features

* add auto-update flow and fix release image loading ([#10](https://github.com/AsuraAce/ambit/issues/10)) ([6ccaa8a](https://github.com/AsuraAce/ambit/commit/6ccaa8a70b1edb839a91cd5dbecad969884446d1))
* add app branding ([#13](https://github.com/AsuraAce/ambit/issues/13)) ([b410603](https://github.com/AsuraAce/ambit/commit/b410603ac7dfd5fb0f5a86eb9f3e03dda62aa61a))
* add browser mock mode ([#16](https://github.com/AsuraAce/ambit/issues/16)) ([7efdf74](https://github.com/AsuraAce/ambit/commit/7efdf741637df0303f5c8fc9f94348e9257fe55f))
* wire support funding links ([#14](https://github.com/AsuraAce/ambit/issues/14)) ([56d4ff5](https://github.com/AsuraAce/ambit/commit/56d4ff5887af72f731448b4902d69526f748e68e))


### Bug Fixes

* adjust database backup defaults ([#20](https://github.com/AsuraAce/ambit/issues/20)) ([79b5c8e](https://github.com/AsuraAce/ambit/commit/79b5c8ef1c7bc3dfc8aa2ad7d50418ca25784ba1))
* fix prod database startup and search performance ([#21](https://github.com/AsuraAce/ambit/issues/21)) ([1fd5ffc](https://github.com/AsuraAce/ambit/commit/1fd5ffc7bb2f0db0da44b0341619d227e34680a3))
* fix Live Watch sync coordination and stabilize the Live Watch card ([#12](https://github.com/AsuraAce/ambit/issues/12)) ([d025822](https://github.com/AsuraAce/ambit/commit/d02582221ab643c3510e54aeaf0bac6821dc481f))
* publish Windows releases only ([#15](https://github.com/AsuraAce/ambit/issues/15)) ([2241547](https://github.com/AsuraAce/ambit/commit/22415473a182e14a4b189a1060eb52900609dd6d))
* release prep library removal and reliability fixes ([#19](https://github.com/AsuraAce/ambit/issues/19)) ([1b5174a](https://github.com/AsuraAce/ambit/commit/1b5174ad8563bab9014de5b3ed27b899637600ef))
* show image skeletons during placeholder queries ([#22](https://github.com/AsuraAce/ambit/issues/22)) ([7f3f088](https://github.com/AsuraAce/ambit/commit/7f3f088b2a1f1a42da5dca8dcfbf3348cbfa3c1f))
* simplify startup loader ([#17](https://github.com/AsuraAce/ambit/issues/17)) ([f21305c](https://github.com/AsuraAce/ambit/commit/f21305c69eb37ed2edac31f9e9f36da6b2732880))

## [0.3.0](https://github.com/AsuraAce/ambit/compare/v0.2.0...v0.3.0) (2026-04-16)


### Features

* **filters:** use typed valid-facet inputs ([#7](https://github.com/AsuraAce/ambit/issues/7)) ([4f56462](https://github.com/AsuraAce/ambit/commit/4f56462226c3e20617cabc40c200cec4f8f253e0))

## [0.2.0](https://github.com/AsuraAce/ambit/compare/v0.1.0...v0.2.0) (2026-04-16)


### Features

* add Gemini CLI automation commands and hooks ([bbacc17](https://github.com/AsuraAce/ambit/commit/bbacc178ffe1c5ebb472f855bb53a9fa7ae4ada5))


### Bug Fixes

* **ci:** add PR checks and stabilize release workflows ([#6](https://github.com/AsuraAce/ambit/issues/6)) ([35b2d0a](https://github.com/AsuraAce/ambit/commit/35b2d0a59782fc13125e067438bd06a89d4fe72d))
* **ui:** resolve production titlebar retraction and collection flickering issues ([d787996](https://github.com/AsuraAce/ambit/commit/d787996b98fb43ada91eab407652095c31fa418b))
