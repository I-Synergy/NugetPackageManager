HUGO_BIN=hugo

.PHONY: prepare release build demo clean

build: prepare
	$(HUGO_BIN) --source demo

demo: prepare
	$(HUGO_BIN) server --buildDrafts --source demo

release: build
	test -d ./demo/resources
	if [ -d ./resources ]; then rm -r ./resources; fi
	cp -r ./demo/resources ./resources

prepare: clean
	mkdir -p demo/themes/hugo-coder
	rsync -av exampleSite/ demo
	rsync -av --exclude='demo' --exclude='exampleSite' --exclude='.git' . demo/themes/hugo-coder

# Removes demo only when "make prepare" created it
clean:
	if [ -d demo/themes/hugo-coder ]; then rm -r demo; fi
