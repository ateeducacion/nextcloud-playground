<?php

declare(strict_types=1);

namespace OCA\ConsoleProbe\Command;

use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

class Hello extends Command {
	protected function configure(): void {
		// Not the ID of the app, as some apps do.
		$this->setName('probe:hello')
			->setDescription('Say hello')
			->addArgument('name', InputArgument::REQUIRED);
	}

	protected function execute(InputInterface $input, OutputInterface $output): int {
		$output->writeln('Hello, ' . $input->getArgument('name'));
		return 0;
	}
}
