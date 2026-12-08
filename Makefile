.PHONY: run stop logs status build clean

# One command to start the whole platform (Docker required).
run:
	@./run.sh

stop:
	@docker compose down --remove-orphans

logs:
	@docker compose logs -f

status:
	@docker compose ps

build:
	@docker compose build

clean:
	@docker compose down --remove-orphans --rmi local
